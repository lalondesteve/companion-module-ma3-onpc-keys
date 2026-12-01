import { randomBytes } from 'node:crypto'
import { InstanceBase, InstanceStatus, type SomeCompanionConfigField } from '@companion-module/base'
import {
	DEFAULT_CONFIG,
	GetConfigFields,
	MIN_XKEY_POLL_INTERVAL_MS,
	type ModuleConfig,
	type ModuleSecrets,
} from './config.js'
import { UpgradeScripts } from './upgrades.js'
import { UpdateActions, type ActionsSchema, type Phase } from './actions.js'
import { UpdateFeedbacks, type FeedbacksSchema } from './feedbacks.js'
import { UpdatePresets } from './presets.js'
import { UpdateVariableDefinitions, snapshotToVariableValues, type VariablesSchema } from './variables.js'
import { parseShortcut, type MaKey } from './keys.js'
import { buildKeyLua, buildShortcutsToggleLua, targetId, validateUser, type KeyTarget } from './lua.js'
import { OscSender } from './osc.js'
import { TerminalSession, resolveTerminalPath } from './terminal.js'
import { XKeyAppearanceImages } from './xkey-images.js'
import {
	buildXKeysPollLua,
	emptyXKeysSnapshot,
	parseXKeysLines,
	snapshotSignature,
	type XKeySlot,
	type XKeysPoll,
	type XKeysSnapshot,
} from './xkeys.js'

export type ModuleSchema = {
	config: ModuleConfig
	secrets: ModuleSecrets
	actions: ActionsSchema
	feedbacks: FeedbacksSchema
	variables: VariablesSchema
}

export { UpgradeScripts }

const PROBE_INTERVAL_MS = 15000
const OSC_RETRY_INTERVAL_MS = 2000
const QUICK_POLL_DELAY_MS = 80
const PROBE_VAR_PREFIX = 'companion_ma3keys_probe'
const HOST_RE = /^[A-Za-z0-9.:_-]+$/

export default class ModuleInstance extends InstanceBase<ModuleSchema> {
	config: ModuleConfig = DEFAULT_CONFIG
	private secrets: ModuleSecrets = {}
	private osc: OscSender | undefined
	private terminal: TerminalSession | undefined
	/** In auto mode: whether the last probe saw an OSC command arrive. */
	private oscWorks = false
	private probing = false
	private polling = false
	private probeTimer: NodeJS.Timeout | undefined
	private pollTimer: NodeJS.Timeout | undefined
	private quickPollTimer: NodeJS.Timeout | undefined
	private pendingReleaseTimer: NodeJS.Timeout | undefined
	/** Unique global variable per module instance so concurrent instances do not collide or accumulate vars. */
	private readonly probeVar = `${PROBE_VAR_PREFIX}_${randomBytes(4).toString('hex')}`
	/** Keys currently held down, so they can be released on shutdown. */
	private held = new Map<string, KeyTarget>()
	/** Releases that failed while a transport was down, retried once it recovers. */
	private pendingReleases = new Map<string, KeyTarget>()
	/** Held keys already released by configUpdated(), so the upcoming button-up does not hit the new host. */
	private releasedByTeardown = new Set<string>()
	/** Serializes press/release and lifecycle transitions so rapid events stay ordered. */
	private sendQueue: Promise<void> = Promise.resolve()
	/** Latest polled X-keys state (X1..X16 + active page). */
	private xkeys: XKeysSnapshot = emptyXKeysSnapshot()
	private xkeysSig = snapshotSignature(this.xkeys)
	private lastXKeysPoll: XKeysPoll | undefined
	private appearanceImages = new XKeyAppearanceImages()
	/** User currently logged into the active TerminalSession (for detecting GUI user switches). */
	private terminalUser = ''

	constructor(internal: unknown) {
		super(internal)
	}

	async init(config: ModuleConfig, _isFirstInit?: boolean, secrets?: ModuleSecrets): Promise<void> {
		this.updateActions()
		this.updateFeedbacks()
		this.updateVariableDefinitions()
		this.updatePresets()
		await this.configUpdated(config, secrets)
	}

	async destroy(): Promise<void> {
		await this.enqueue(async () => {
			await this.releaseAll(false)
			this.teardown()
		})
	}

	async configUpdated(config: ModuleConfig, secrets?: ModuleSecrets): Promise<void> {
		await this.enqueue(async () => {
			const nextConfig: ModuleConfig = { ...DEFAULT_CONFIG, ...config }
			const host = nextConfig.host.trim()
			nextConfig.host = host
			const sameTarget =
				host === this.config.host && nextConfig.user === this.config.user && nextConfig.display === this.config.display

			await this.releaseAll(sameTarget)
			this.teardown()
			this.config = nextConfig
			this.secrets = secrets ?? {}
			this.oscWorks = false
			// Connection label may change right before configUpdated(); keep preset variable refs synced.
			this.updatePresets()
			if (!sameTarget || nextConfig.transport === 'osc') {
				this.applyXKeysSnapshot(emptyXKeysSnapshot())
			}

			const { transport, oscPort, terminalPath } = this.config
			if (transport !== 'terminal') {
				if (HOST_RE.test(host)) {
					this.osc = new OscSender(host, oscPort)
				} else if (transport === 'osc') {
					this.updateStatus(InstanceStatus.BadConfig, `invalid onPC host "${host}"`)
					return
				}
			}
			if (transport !== 'osc') {
				const resolvedPath = resolveTerminalPath(terminalPath)
				if (!resolvedPath) {
					this.updateStatus(
						InstanceStatus.ConnectionFailure,
						'grandMA3 Terminal not found; install it or set its path in config',
					)
					return
				}
				const term = new TerminalSession(
					resolvedPath,
					host,
					(level, msg) => this.log(level, msg),
					(ready, reason) => {
						if (this.terminal !== term) return
						if (ready) {
							void this.enqueue(async () => {
								if (this.terminal === term && term.ready && this.pendingReleases.size > 0) {
									await this.flushPendingReleases(true)
								}
							})
							void this.onTerminalReady(term)
						} else {
							this.stopPolling()
							this.refreshStatus(reason)
						}
					},
				)
				this.terminal = term
				this.updateStatus(InstanceStatus.Connecting)
				term.start()
			} else {
				this.updateStatus(InstanceStatus.Ok, `OSC to ${host}:${oscPort} (not verified)`)
				if (this.pendingReleases.size > 0) this.schedulePendingReleaseRetry()
			}
			if (transport === 'auto') {
				this.probeTimer = setInterval(() => void this.probe(), PROBE_INTERVAL_MS)
			}
		})
	}

	getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields()
	}

	updateActions(): void {
		UpdateActions(this)
	}

	updateFeedbacks(): void {
		UpdateFeedbacks(this)
	}

	updateVariableDefinitions(): void {
		UpdateVariableDefinitions(this)
	}

	updatePresets(): void {
		UpdatePresets(this)
	}

	getXKeysSnapshot(): XKeysSnapshot {
		return this.xkeys
	}

	getXKeySlot(index: number): XKeySlot | undefined {
		if (!Number.isInteger(index) || index < 1 || index > this.xkeys.slots.length) return undefined
		return this.xkeys.slots[index - 1]
	}

	private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.sendQueue.then(fn, fn)
		this.sendQueue = next.then(
			() => undefined,
			() => undefined,
		)
		return next
	}

	private clearPendingReleaseTimer(): void {
		clearInterval(this.pendingReleaseTimer)
		this.pendingReleaseTimer = undefined
	}

	private schedulePendingReleaseRetry(): void {
		if (this.config.transport !== 'osc' || this.pendingReleases.size === 0 || this.pendingReleaseTimer) return
		this.pendingReleaseTimer = setInterval(() => {
			void this.enqueue(async () => this.flushPendingReleases())
		}, OSC_RETRY_INTERVAL_MS)
		this.pendingReleaseTimer.unref()
	}

	private stopPolling(): void {
		clearInterval(this.pollTimer)
		this.pollTimer = undefined
		clearTimeout(this.quickPollTimer)
		this.quickPollTimer = undefined
		this.polling = false
		this.lastXKeysPoll = undefined
	}

	private startPolling(term: TerminalSession): void {
		this.stopPolling()
		const rawInterval = Math.trunc(Number(this.config.pollInterval) || 0)
		if (rawInterval <= 0 || this.terminal !== term || !term.ready) return
		const intervalMs = Math.max(MIN_XKEY_POLL_INTERVAL_MS, rawInterval)
		void this.pollXKeys(term)
		this.pollTimer = setInterval(() => void this.pollXKeys(term), intervalMs)
		this.pollTimer.unref()
	}

	private scheduleQuickPoll(): void {
		const term = this.terminal
		if (!term?.ready || Math.trunc(Number(this.config.pollInterval) || 0) <= 0) return
		clearTimeout(this.quickPollTimer)
		this.quickPollTimer = setTimeout(() => {
			this.quickPollTimer = undefined
			void this.pollXKeys(term)
		}, QUICK_POLL_DELAY_MS)
		this.quickPollTimer.unref()
	}

	private teardown(): void {
		clearInterval(this.probeTimer)
		this.probeTimer = undefined
		this.stopPolling()
		this.clearPendingReleaseTimer()
		this.probing = false
		this.terminalUser = ''
		this.terminal?.stop()
		this.terminal = undefined
		this.osc?.close()
		this.osc = undefined
	}

	/** Resolve the target user name: explicit config.user, or auto-detected active GUI user from onPC. */
	private async resolveTargetUser(term: TerminalSession): Promise<string | undefined> {
		const configured = this.config.user.trim()
		if (configured !== '') {
			try {
				return validateUser(configured)
			} catch {
				return undefined
			}
		}
		const nonce = randomBytes(4).toString('hex')
		try {
			const m = await term.query(
				`Lua "local g=Root().Temp.Cmdlines[1] Printf('MA3KGUI_'..'${nonce}='..tostring(g and g.USER and g.USER.Name or ''))"`,
				new RegExp(`MA3KGUI_${nonce}=([^\\r\\n]*)`),
			)
			const detected = m[1].trim()
			if (!detected) return undefined
			return validateUser(detected)
		} catch (e) {
			this.log('debug', `could not auto-detect active onPC user: ${(e as Error).message}`)
			return undefined
		}
	}

	/** Log the Terminal session into the target grandMA3 user so CurrentExecPage()/GetExecutor() match their page. */
	private async loginTerminalUser(term: TerminalSession, explicitUser?: string): Promise<void> {
		const user = explicitUser ?? (await this.resolveTargetUser(term))
		if (!user || this.terminal !== term || !term.ready) return
		if (this.terminalUser.toLowerCase() === user.toLowerCase()) return
		if (this.terminalUser === '' && user.toLowerCase() === 'admin') {
			this.terminalUser = 'Admin'
			return
		}
		const password = this.secrets.password ?? ''
		if (/["\r\n]/.test(password)) {
			this.log('warn', 'grandMA3 password cannot contain quotes or line breaks; skipping Terminal user login')
			return
		}
		const loginCmd = password ? `Login "${user}" "${password}"` : `Login "${user}"`
		const nonce = randomBytes(4).toString('hex')
		try {
			term.send(loginCmd)
			const m = await term.query(
				`Lua "Printf('MA3KWHO_'..'${nonce}='..tostring(CurrentUser() and CurrentUser().Name))"`,
				new RegExp(`MA3KWHO_${nonce}=([^\\r\\n]+)`),
			)
			if (this.terminal !== term) return
			const actual = m[1].trim()
			this.terminalUser = actual
			if (actual.toLowerCase() !== user.toLowerCase()) {
				this.log(
					'warn',
					`grandMA3 Terminal login as "${user}" did not switch user (still "${actual}"); X-key feedback will read "${actual}"'s page`,
				)
			} else {
				this.log('info', `grandMA3 Terminal switched to user "${actual}" for X-key feedback`)
			}
		} catch (e) {
			this.log('warn', `grandMA3 Terminal login as "${user}" failed: ${(e as Error).message}`)
		}
	}

	private async onTerminalReady(term: TerminalSession): Promise<void> {
		this.appearanceImages = new XKeyAppearanceImages()
		this.terminalUser = ''
		await this.loginTerminalUser(term)
		if (this.terminal !== term || !term.ready) return
		this.startPolling(term)
		void this.probe()
	}

	private applyXKeysSnapshot(snap: XKeysSnapshot): void {
		const sig = snapshotSignature(snap)
		if (sig === this.xkeysSig) return
		this.xkeys = snap
		this.xkeysSig = sig
		this.setVariableValues(snapshotToVariableValues(snap))
		this.checkFeedbacks('xkey_assigned', 'xkey_active', 'xkey_appearance')
	}

	private async applyXKeysWithAppearance(term: TerminalSession, snap: XKeysSnapshot): Promise<void> {
		const images = this.appearanceImages
		this.applyXKeysSnapshot(images.withColors(snap))
		if ((await images.refreshOne(term, snap)) && this.terminal === term && this.appearanceImages === images) {
			this.applyXKeysSnapshot(images.withColors(snap))
		}
	}

	private async readXKeys(term: TerminalSession, previous?: XKeysPoll): Promise<XKeysPoll> {
		const nonce = randomBytes(4).toString('hex')
		const lines = await term.queryLines(
			buildXKeysPollLua(nonce, previous?.fingerprint),
			new RegExp(`XK[RE]_${nonce}=`),
			new RegExp(`XKE_${nonce}=-?\\d{1,19}$`),
			2500,
		)
		return parseXKeysLines(lines, nonce, previous)
	}

	private async pollXKeys(term: TerminalSession): Promise<void> {
		if (this.polling || this.terminal !== term || !term.ready) return
		this.polling = true
		try {
			let result = await this.readXKeys(term, this.lastXKeysPoll)
			if (this.terminal !== term) return
			const { guiUser } = result.snapshot
			// In auto-detect user mode, follow the active GUI user if someone switches users on onPC.
			if (
				this.config.user.trim() === '' &&
				guiUser !== '' &&
				guiUser.toLowerCase() !== this.terminalUser.toLowerCase()
			) {
				try {
					const nextUser = validateUser(guiUser)
					await this.loginTerminalUser(term, nextUser)
					if (this.terminal !== term || !term.ready) return
					result = await this.readXKeys(term)
				} catch {
					// Keep the snapshot we already parsed if switching failed.
				}
			}
			if (this.terminal !== term || !term.ready) return
			this.lastXKeysPoll = result
			await this.applyXKeysWithAppearance(term, result.snapshot)
		} catch (e) {
			this.log('debug', `X-key feedback poll failed: ${(e as Error).message}`)
		} finally {
			if (this.terminal === term) this.polling = false
		}
	}

	/** Auto mode: send a nonce to this instance's global variable over OSC and read & delete it via Terminal. */
	private async probe(): Promise<void> {
		if (this.probing) return
		const { osc, terminal } = this
		if (!terminal?.ready) return this.refreshStatus()
		if (this.config.transport !== 'auto' || !osc) return this.refreshStatus()
		this.probing = true
		const nonce = randomBytes(4).toString('hex')
		let works = false
		try {
			await osc.send(`SetGlobalVariable "${this.probeVar}" "${nonce}"`)
			await new Promise((r) => setTimeout(r, 250))
			if (this.osc !== osc || this.terminal !== terminal) return
			const m = await terminal.query(
				`Lua "local g=GlobalVars() local v=tostring((GetVar(g,'${this.probeVar}'))) if v=='${nonce}' then DelVar(g,'${this.probeVar}') end Printf('MA3KPROBE_${nonce}='..v)"`,
				new RegExp(`MA3KPROBE_${nonce}=([A-Za-z0-9]+)`),
			)
			works = m[1] === nonce
		} catch (e) {
			this.log('debug', `OSC probe failed: ${(e as Error).message}`)
		} finally {
			if (this.osc === osc && this.terminal === terminal) this.probing = false
		}
		if (this.osc !== osc || this.terminal !== terminal) return
		if (works !== this.oscWorks) {
			this.log(
				'info',
				works ? 'OSC commands reach onPC; using OSC' : 'OSC commands do not reach onPC; using grandMA3 Terminal',
			)
		}
		this.oscWorks = works
		if (this.pendingReleases.size > 0) void this.enqueue(async () => this.flushPendingReleases())
		this.refreshStatus()
	}

	private refreshStatus(reason?: string): void {
		const { transport, host, oscPort } = this.config
		if (transport === 'osc') return
		if (!this.terminal?.ready) {
			this.updateStatus(InstanceStatus.ConnectionFailure, reason ?? 'grandMA3 Terminal not connected')
		} else if (transport === 'auto' && this.oscWorks) {
			this.updateStatus(InstanceStatus.Ok, `OSC ${host}:${oscPort}`)
		} else if (transport === 'auto') {
			this.updateStatus(InstanceStatus.Ok, `grandMA3 Terminal (OSC ${host}:${oscPort} not answering)`)
		} else {
			this.updateStatus(InstanceStatus.Ok, 'grandMA3 Terminal')
		}
	}

	private async run(command: string): Promise<void> {
		const { transport } = this.config
		if (this.osc && (transport === 'osc' || (transport === 'auto' && this.oscWorks))) {
			await this.osc.send(command)
		} else if (this.terminal) {
			this.terminal.send(command)
		} else {
			throw new Error('no transport')
		}
	}

	private async flushPendingReleases(preferTerminal = false): Promise<void> {
		const { user, display } = this.config
		for (const [id, target] of [...this.pendingReleases.entries()]) {
			const cmd = buildKeyLua(target, false, user, display)
			try {
				if (preferTerminal && this.terminal?.ready) {
					this.terminal.send(cmd)
				} else {
					await this.run(cmd)
				}
				this.pendingReleases.delete(id)
			} catch {
				if (!preferTerminal && this.config.transport === 'auto' && this.terminal?.ready) {
					try {
						this.terminal.send(cmd)
						this.pendingReleases.delete(id)
						continue
					} catch {
						// Terminal also failed; keep queued for the next retry.
					}
				}
				// Transport still down; keep queued for the next retry.
				break
			}
		}
		if (this.pendingReleases.size === 0) this.clearPendingReleaseTimer()
	}

	private async releaseAll(keepFailed: boolean): Promise<void> {
		const { user, display } = this.config
		const toRelease = new Map<string, KeyTarget>([...this.pendingReleases, ...this.held])
		const nextPending = new Map<string, KeyTarget>()
		for (const [id, target] of [...toRelease.entries()].reverse()) {
			const wasHeld = this.held.has(id)
			if (wasHeld) this.releasedByTeardown.add(id)
			try {
				await this.run(buildKeyLua(target, false, user, display))
			} catch {
				if (keepFailed) nextPending.set(id, target)
			}
		}
		this.held.clear()
		this.pendingReleases = nextPending
		if (this.pendingReleases.size === 0) this.clearPendingReleaseTimer()
	}

	private async dispatchTarget(target: KeyTarget, phase: Phase, what: string): Promise<void> {
		await this.enqueue(async () => {
			const id = targetId(target)
			if (phase === 'up' && this.releasedByTeardown.delete(id)) {
				// Release was already sent during configUpdated(); don't send a stale release to the new host.
				return
			}
			const send = async (down: boolean) => {
				try {
					await this.run(buildKeyLua(target, down, this.config.user, this.config.display))
					return true
				} catch (e) {
					this.log('warn', `${what} ${down ? 'press' : 'release'} failed: ${(e as Error).message}`)
					return false
				}
			}
			let sentAny = false
			if (phase === 'down' || phase === 'tap') {
				if (phase === 'down') this.releasedByTeardown.delete(id)
				if (await send(true)) {
					sentAny = true
					this.pendingReleases.delete(id)
					this.held.set(id, target)
				}
			}
			if (phase === 'up' || phase === 'tap') {
				const wasHeld = this.held.delete(id)
				const wasPending = this.pendingReleases.has(id)
				// Release even if the press failed, so a key can never stay stuck down.
				if (await send(false)) {
					sentAny = true
					this.pendingReleases.delete(id)
				} else if (wasHeld || wasPending) {
					this.pendingReleases.set(id, target)
					this.schedulePendingReleaseRetry()
				}
			}
			if (sentAny && this.config.transport === 'osc' && this.pendingReleases.size > 0) {
				await this.flushPendingReleases()
			}
			if (sentAny && this.shouldQuickPoll(target)) {
				this.scheduleQuickPoll()
			}
		})
	}

	private shouldQuickPoll(target: KeyTarget): boolean {
		if (target.kind === 'keycode') {
			return /^X([1-9]|1[0-6])$/.test(target.keyCode) || target.keyCode === 'PAGE_UP' || target.keyCode === 'PAGE_DOWN'
		}
		if (target.kind === 'exec') {
			return (
				(target.executorIndex >= 191 && target.executorIndex <= 198) ||
				(target.executorIndex >= 291 && target.executorIndex <= 298)
			)
		}
		return false
	}

	/** Press, release or tap a cataloged grandMA3 hardware key or special executor. */
	async sendMaKey(key: MaKey, phase: Phase): Promise<void> {
		if (key.kind === 'shortcuts_toggle') {
			if (phase === 'up') return
			await this.enqueue(async () => {
				try {
					await this.run(buildShortcutsToggleLua(this.config.user))
				} catch (e) {
					this.log('warn', `${key.label} toggle failed: ${(e as Error).message}`)
				}
			})
			return
		}
		await this.dispatchTarget(key, phase, key.label)
	}

	/** Press, release or tap a numbered executor key on the current page. */
	async sendExecutor(executorIndex: number, phase: Phase): Promise<void> {
		await this.dispatchTarget({ kind: 'exec', executorIndex }, phase, `Exec ${executorIndex}`)
	}

	/** Press, release or tap a key given in MA shortcut notation. */
	async sendShortcut(shortcut: string, phase: Phase, what: string): Promise<void> {
		const stroke = parseShortcut(shortcut)
		await this.dispatchTarget({ kind: 'raw_shortcut', stroke }, phase, what)
	}
}
