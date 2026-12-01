import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { InstanceStatus } from '@companion-module/base'
import { PNG } from 'pngjs'
import { EXECUTOR_MAX, EXECUTOR_MIN, MA_KEY_MAP, MA_KEYS, parseExecutorIndex, parseShortcut } from '../keys.js'
import { buildKeyLua, buildShortcutsToggleLua, targetId } from '../lua.js'
import ModuleInstance from '../main.js'
import { DEFAULT_CONFIG, type ModuleConfig } from '../config.js'
import { TerminalSession, compareVersionsDesc, resolveTerminalPath } from '../terminal.js'
import {
	XKEY_COUNT,
	XKEY_EXECUTORS,
	buildXKeysPollLua,
	contrastTextColor,
	emptyXKeysSnapshot,
	parseXKeysLines,
	snapshotSignature,
} from '../xkeys.js'
import { getVariableDefinitions, snapshotToVariableValues } from '../variables.js'
import { UpdatePresets } from '../presets.js'
import type { CompanionPresetDefinitions, CompanionPresetSection } from '@companion-module/base'
import type { ModuleSchema } from '../main.js'

const LONG_USER = 'Lighting Designer Workstation 01' // 32 chars

function createTestInstance(): {
	instance: ModuleInstance
	statuses: Array<{ status: InstanceStatus; message: string | null }>
	variableUpdates: Array<Record<string, unknown>>
	feedbackChecks: string[][]
} {
	const statuses: Array<{ status: InstanceStatus; message: string | null }> = []
	const variableUpdates: Array<Record<string, unknown>> = []
	const feedbackChecks: string[][] = []
	const context = {
		_isInstanceContext: true,
		id: 'test-id',
		label: 'ma3_keys',
		updateStatus: (status: InstanceStatus, message: string | null) => {
			statuses.push({ status, message })
		},
		setActionDefinitions: () => {},
		setPresetDefinitions: () => {},
		setFeedbackDefinitions: () => {},
		setVariableDefinitions: () => {},
		setVariableValues: (values: Record<string, unknown>) => {
			variableUpdates.push(values)
		},
		checkFeedbacks: (...ids: string[]) => {
			feedbackChecks.push(ids)
		},
		checkFeedbacksById: () => {},
		saveConfig: () => {},
		log: () => {},
	}
	return { instance: new ModuleInstance(context), statuses, variableUpdates, feedbackChecks }
}

type FakeOsc = {
	send: (cmd: string) => Promise<void>
	close: () => void
}

type FakeTerminal = {
	ready: boolean
	send: (cmd: string) => void
	query: (cmd: string, match: RegExp) => Promise<RegExpMatchArray>
	queryLines: (cmd: string, collect: RegExp, end: RegExp, timeoutMs?: number) => Promise<string[]>
	start: () => void
	stop: () => void
}

type InternalInstance = {
	osc?: FakeOsc
	terminal?: FakeTerminal
	oscWorks: boolean
	pendingReleases: Map<string, unknown>
	sendQueue: Promise<void>
	probe: () => Promise<void>
	pollXKeys: (term: FakeTerminal) => Promise<void>
	flushPendingReleases: (preferTerminal?: boolean) => Promise<void>
}

void describe('manifest', () => {
	void it('declares runtime.permissions for child-process and filesystem', () => {
		const raw = readFileSync(resolve(process.cwd(), 'companion/manifest.json'), 'utf8')
		const manifest = JSON.parse(raw) as { runtime?: { permissions?: Record<string, unknown> } }
		assert.equal(manifest.runtime?.permissions?.['child-process'], true)
		assert.equal(manifest.runtime?.permissions?.['filesystem'], true)
	})
})

void describe('MA_KEYS catalog', () => {
	void it('has unique IDs and includes all 144 SCVirtualKeyCode keys plus 15 special executors and 2 toggles', () => {
		assert.equal(MA_KEYS.length, MA_KEY_MAP.size)
		const keycodes = MA_KEYS.filter((k) => k.kind === 'keycode')
		const specials = MA_KEYS.filter((k) => k.kind === 'special_exec')
		assert.equal(keycodes.length, 144)
		assert.equal(specials.length, 15)
		assert.equal(MA_KEYS.length, 161)

		// No duplicate keyCodes or specialExecs.
		assert.equal(new Set(keycodes.map((k) => k.keyCode)).size, 144)
		assert.equal(new Set(specials.map((k) => k.specialExec)).size, 15)
	})

	void it('preserves existing key IDs for backwards compatibility', () => {
		for (const id of ['STORE', 'CLEAR', 'PLEASE', 'MA', 'ESC', 'UNDO', 'SHORTCUTS', 'X1', 'X8']) {
			assert.ok(MA_KEY_MAP.has(id), `missing expected id ${id}`)
		}
		const ma = MA_KEY_MAP.get('MA')
		assert.equal(ma?.kind, 'keycode')
		if (ma?.kind === 'keycode') assert.equal(ma.keyCode, 'MA1')
		const undo = MA_KEY_MAP.get('UNDO')
		assert.equal(undo?.kind, 'keycode')
		if (undo?.kind === 'keycode') assert.equal(undo.keyCode, 'OOPS')
	})
})

void describe('parseShortcut', () => {
	void it('parses single keys and modifiers', () => {
		assert.deepEqual(parseShortcut('S'), { key: 'S', shift: false, ctrl: false, alt: false })
		assert.deepEqual(parseShortcut('Ctrl+Alt+S'), { key: 'S', shift: false, ctrl: true, alt: true })
		assert.deepEqual(parseShortcut('Option + Control + F12'), { key: 'F12', shift: false, ctrl: true, alt: true })
	})

	void it('rejects empty, malformed, or unsafe shortcuts', () => {
		assert.throws(() => parseShortcut(''))
		assert.throws(() => parseShortcut('   '))
		assert.throws(() => parseShortcut('Ctrl++'))
		assert.throws(() => parseShortcut('+S'))
		assert.throws(() => parseShortcut('Meta+S'))
		assert.throws(() => parseShortcut('S"'))
	})
})

void describe('parseExecutorIndex', () => {
	void it('accepts integers in 101..490 and rejects out-of-range or non-integer values', () => {
		assert.equal(parseExecutorIndex(EXECUTOR_MIN), 101)
		assert.equal(parseExecutorIndex(401), 401)
		assert.equal(parseExecutorIndex(EXECUTOR_MAX), 490)
		assert.throws(() => parseExecutorIndex(100))
		assert.throws(() => parseExecutorIndex(491))
		assert.throws(() => parseExecutorIndex(101.5))
		assert.throws(() => parseExecutorIndex('abc'))
	})
})

void describe('buildKeyLua', () => {
	void it('generates valid single-line Lua under 1024 bytes for every key in MA_KEYS even with long user and display', () => {
		for (const key of MA_KEYS) {
			if (key.kind === 'shortcuts_toggle') {
				const cmd = buildShortcutsToggleLua(LONG_USER)
				assert.ok(!/[\r\n]/.test(cmd))
				assert.ok(cmd.includes('KeyboardShortcutsActive=not p.KeyboardShortcutsActive'))
				continue
			}
			for (const down of [true, false]) {
				const cmd = buildKeyLua(key, down, LONG_USER, 99)
				assert.ok(!/[\r\n]/.test(cmd), `multiline Lua for ${key.id}`)
				assert.ok(cmd.length < 1024, `Lua too long (${cmd.length} bytes) for ${key.id}`)
				assert.ok(cmd.startsWith('Lua "') && cmd.endsWith('"'))
				assert.ok(cmd.includes(down ? "'press'" : "'release'"))
			}
		}
	})

	void it('passes Shift+, Ctrl+, and Alt+ modifier checks to Keyboard() and covers all 35 safe scratch chords', () => {
		const cmd = buildKeyLua({ kind: 'keycode', keyCode: 'STORE' }, true, 'steve', 1)
		assert.ok(
			cmd.includes("pcall(Keyboard,1,'press',k,s:find'Shift%+'~=nil,s:find'Ctrl%+'~=nil,s:find'Alt%+'~=nil)"),
			'Keyboard() must forward Shift+, Ctrl+, and Alt+ modifiers',
		)
		const match = cmd.match(/\('([A-Z0-9]+)'\):gmatch/)
		assert.ok(match, 'scratch pool missing')
		const pool = match[1]
		assert.equal(pool.length, 35)
		assert.equal(new Set(pool.split('')).size, 35)
		assert.ok(!pool.includes('D'), 'Ctrl+Alt+D must remain excluded')
	})

	void it('builds executor and special executor matching/setup clauses under 1024 bytes on release with long user', () => {
		const execCmd = buildKeyLua({ kind: 'exec', executorIndex: 490 }, false, LONG_USER, 99)
		assert.ok(execCmd.length < 1024, `exec Lua too long (${execCmd.length} bytes)`)
		assert.ok(execCmd.includes("g(c,K)=='EXEC' and g(c,'ExecutorIndex')=='490'"))
		assert.ok(execCmd.includes("e:Set('ExecutorIndex',490)"))
		assert.ok(execCmd.includes("pcall(Keyboard,99,'release'"))

		const spCmd = buildKeyLua({ kind: 'special_exec', specialExec: 'GrandKnob' }, false, LONG_USER, 99)
		assert.ok(spCmd.length < 1024, `special_exec Lua too long (${spCmd.length} bytes)`)
		assert.ok(spCmd.includes("g(c,K)=='EXEC' and g(c,'SpecialExec')=='GrandKnob'"))
		assert.ok(spCmd.includes("e:Set('SpecialExec','GrandKnob')"))
	})

	void it('does not save/restore ShCuts for raw F10 or Desk Lock F9', () => {
		const f10 = buildKeyLua(
			{ kind: 'raw_shortcut', stroke: { key: 'F10', shift: false, ctrl: false, alt: false } },
			true,
			'steve',
			1,
		)
		assert.equal(f10, `Lua "Keyboard(1,'press','F10',false,false,false)"`)

		const lock = buildKeyLua({ kind: 'desk_lock' }, true, 'steve', 1)
		assert.equal(lock, `Lua "Keyboard(1,'press','F9',false,false,false)"`)
	})

	void it('auto-detects the active GUI user in Lua when user is blank', () => {
		const cmd = buildKeyLua({ kind: 'exec', executorIndex: 490 }, false, '', 99)
		assert.ok(cmd.length < 1024, `auto-user Lua too long (${cmd.length} bytes)`)
		assert.ok(cmd.includes('Root().Temp.Cmdlines[1]'))
		assert.ok(!cmd.includes('ShowData().Users'))

		const toggle = buildShortcutsToggleLua('')
		assert.ok(toggle.includes('Root().Temp.Cmdlines[1]'))
	})

	void it('rejects unsafe user names and invalid keycodes', () => {
		assert.throws(() => buildKeyLua({ kind: 'keycode', keyCode: 'STORE' }, true, "steve']", 1))
		assert.throws(() => buildKeyLua({ kind: 'keycode', keyCode: "STORE'" }, true, 'steve', 1))
		assert.throws(() => buildKeyLua({ kind: 'special_exec', specialExec: 'Bad Name' }, true, 'steve', 1))
	})

	void it('produces distinct targetId values across target kinds', () => {
		const ids = [
			targetId({ kind: 'keycode', keyCode: 'STORE' }),
			targetId({ kind: 'exec', executorIndex: 101 }),
			targetId({ kind: 'special_exec', specialExec: 'GrandKnob' }),
			targetId({ kind: 'desk_lock' }),
			targetId({ kind: 'raw_shortcut', stroke: { key: 'S', shift: false, ctrl: false, alt: false } }),
		]
		assert.equal(new Set(ids).size, ids.length)
	})
})

void describe('TerminalSession', () => {
	void it('sorts grandMA3 versions numerically descending and preserves explicit terminal paths', () => {
		const sorted = ['grandMA3 Terminal 2.5.1.1.app', 'grandMA3 Terminal 2.10.0.0.app', 'grandMA3 Terminal 2.4.0.2.app']
		sorted.sort(compareVersionsDesc)
		assert.deepEqual(sorted, [
			'grandMA3 Terminal 2.10.0.0.app',
			'grandMA3 Terminal 2.5.1.1.app',
			'grandMA3 Terminal 2.4.0.2.app',
		])
		assert.equal(resolveTerminalPath('/custom/app_terminal'), '/custom/app_terminal')
		assert.equal(resolveTerminalPath('', 'darwin', ['/nonexistent/dir']), undefined)
	})

	void it('retries after an asynchronous spawn failure (ENOENT)', async () => {
		let failures = 0
		let resolveSecond: () => void = () => {}
		let rejectSecond: (err: Error) => void = () => {}
		const secondFailure = new Promise<void>((resolve, reject) => {
			resolveSecond = resolve
			rejectSecond = reject
		})
		const deadline = setTimeout(() => rejectSecond(new Error('timed out waiting for ENOENT retry')), 5000)
		deadline.unref()
		const session = new TerminalSession(
			'/nonexistent/path/to/app_terminal',
			'127.0.0.1',
			() => {},
			(ready) => {
				if (!ready) {
					failures++
					if (failures >= 2) resolveSecond()
				}
			},
			20,
		)
		session.start()
		try {
			await secondFailure
			assert.ok(failures >= 2)
		} finally {
			clearTimeout(deadline)
			session.stop()
		}
	})
})

void describe('ModuleInstance lifecycle & release recovery', () => {
	void it('does not send a stale button-up to a new host after configUpdated() released it on the old host', async () => {
		const { instance } = createTestInstance()
		const priv = instance as unknown as InternalInstance
		const hostA: string[] = []
		const hostB: string[] = []

		const cfgA: ModuleConfig = { ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1' }
		await instance.configUpdated(cfgA)
		priv.osc?.close()
		priv.osc = {
			send: async (cmd) => {
				hostA.push(cmd)
			},
			close: () => {},
		}

		await instance.sendExecutor(101, 'down')
		assert.equal(hostA.length, 1)

		const cfgB: ModuleConfig = { ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.2' }
		await instance.configUpdated(cfgB)
		priv.osc?.close()
		priv.osc = {
			send: async (cmd) => {
				hostB.push(cmd)
			},
			close: () => {},
		}
		// Release was already sent to host A during configUpdated().
		assert.equal(hostA.length, 2)
		assert.ok(hostA[1].includes("'release'"))

		// User now releases the button: must NOT hit host B.
		await instance.sendExecutor(101, 'up')
		assert.equal(hostB.length, 0)

		// Subsequent press+release on host B works normally.
		await instance.sendExecutor(101, 'down')
		await instance.sendExecutor(101, 'up')
		assert.equal(hostB.length, 2)
		await instance.destroy()
	})

	void it('preserves a failed release across reconfiguration to the same destination and flushes when recovered', async () => {
		const { instance } = createTestInstance()
		const priv = instance as unknown as InternalInstance
		let failSend = false
		const sent: string[] = []

		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1' })
		priv.osc?.close()
		priv.osc = {
			send: async (cmd) => {
				if (failSend) throw new Error('temporary failure')
				sent.push(cmd)
			},
			close: () => {},
		}

		await instance.sendExecutor(101, 'down')
		failSend = true
		await instance.sendExecutor(101, 'up')
		assert.equal(priv.pendingReleases.size, 1)

		// Reconfigure to the same host/user/display while old transport is still failing.
		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1', oscPort: 8082 })
		assert.equal(priv.pendingReleases.size, 1)

		// Once transport works again, another action (or retry timer) flushes the pending release.
		priv.osc?.close()
		failSend = false
		priv.osc = {
			send: async (cmd) => {
				sent.push(cmd)
			},
			close: () => {},
		}
		await instance.sendExecutor(102, 'tap')
		assert.equal(priv.pendingReleases.size, 0)
		assert.ok(
			sent.some((c) => c.includes("ExecutorIndex',101") && c.includes("'release'")),
			'pending release for exec 101 must be flushed',
		)
		await instance.destroy()
	})

	void it('flushes pending releases through Terminal when auto mode falls back from OSC', async () => {
		const { instance } = createTestInstance()
		const priv = instance as unknown as InternalInstance
		const termSent: string[] = []

		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1' })
		priv.osc?.close()
		instance.config = { ...DEFAULT_CONFIG, transport: 'auto', host: '127.0.0.1' }
		let failOsc = false
		priv.oscWorks = true
		priv.osc = {
			send: async () => {
				if (failOsc) throw new Error('osc down')
			},
			close: () => {},
		}
		priv.terminal = {
			ready: true,
			send: (cmd) => termSent.push(cmd),
			query: async () => {
				throw new Error('not called when osc send fails')
			},
			queryLines: async () => [],
			start: () => {},
			stop: () => {},
		}

		await instance.sendExecutor(101, 'down')
		failOsc = true
		await instance.sendExecutor(101, 'up')
		assert.equal(priv.pendingReleases.size, 1)

		// Probe detects OSC failure and switches to Terminal; pending release must flush via Terminal.
		await priv.probe()
		await priv.sendQueue
		assert.equal(priv.oscWorks, false)
		assert.equal(priv.pendingReleases.size, 0)
		assert.equal(termSent.length, 1)
		assert.ok(termSent[0].includes("'release'"))
		await instance.destroy()
	})

	void it('suppresses stale button-up after failed same-target reconfig followed by host switch and tap', async () => {
		const { instance } = createTestInstance()
		const priv = instance as unknown as InternalInstance
		const hostB: string[] = []
		let failA = false

		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1' })
		priv.osc?.close()
		priv.osc = {
			send: async () => {
				if (failA) throw new Error('A down')
			},
			close: () => {},
		}

		await instance.sendExecutor(101, 'down')
		failA = true
		// First reconfig: same host, release fails -> moves to pendingReleases but still marks stale-up.
		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.1', oscPort: 8082 })
		// Second reconfig: switch to host B.
		await instance.configUpdated({ ...DEFAULT_CONFIG, transport: 'osc', host: '127.0.0.2' })
		priv.osc?.close()
		priv.osc = {
			send: async (cmd) => {
				hostB.push(cmd)
			},
			close: () => {},
		}

		// An intervening tap on B must not clear the stale-up marker.
		await instance.sendExecutor(101, 'tap')
		assert.equal(hostB.length, 2)
		// Original finger-up from host A must be consumed without hitting B.
		await instance.sendExecutor(101, 'up')
		assert.equal(hostB.length, 2)
		await instance.destroy()
	})

	void it('does not overwrite synchronous invalid-host ConnectionFailure with Connecting', async () => {
		const { instance, statuses } = createTestInstance()
		await instance.configUpdated({
			...DEFAULT_CONFIG,
			transport: 'terminal',
			terminalPath: '/nonexistent/app_terminal',
			host: 'bad host!',
		})
		const last = statuses.at(-1)
		assert.equal(last?.status, InstanceStatus.ConnectionFailure)
		await instance.destroy()
	})
})

void describe('X-Keys live feedback & variables', () => {
	void it('maps both X-key rows and keeps the Lua query within the Terminal command limit', () => {
		assert.equal(XKEY_COUNT, 16)
		assert.deepEqual(XKEY_EXECUTORS.slice(0, 8), [291, 292, 293, 294, 295, 296, 297, 298])
		assert.deepEqual(XKEY_EXECUTORS.slice(8), [191, 192, 193, 194, 195, 196, 197, 198])

		const lua = buildXKeysPollLua('a1b2c3d4', '-9223372036854775808')
		assert.ok(!/[\r\n\\]/.test(lua), 'poll Lua must be single-line and backslash-free')
		assert.ok(lua.length <= 1007, `poll Lua too long (${lua.length} bytes)`)
		assert.ok(!lua.includes('XKR_a1b2c3d4='), 'Lua source must not contain literal row prefix')
		assert.ok(!lua.includes('XKE_a1b2c3d4'), 'Lua source must not contain literal end marker')
		assert.ok(lua.includes('o.IsRunningPlayback or o.HasActivePlayback'))
		assert.throws(() => buildXKeysPollLua("bad'nonce"))
		assert.throws(() => buildXKeysPollLua('a1b2c3d4', 'nil'))
	})

	void it('parses changed snapshots and reuses the last snapshot when MA3 sends only a matching fingerprint', () => {
		const lines = [
			'steve[Fixture]>XKR_deadbeef=3004\tA1-S04 Chambre\tsteve',
			'XKR_deadbeef=1\tStrobe Bump\tFlash\t1\tffdd00',
			'XKR_deadbeef=9\tHaze Toggle\tToggle\t0\t102040',
			'XKR_deadbeef=99\tIgnored Out Of Range\tGo+\t1\tffffff',
			'XKE_deadbeef=-9223372036854775808',
		]
		const poll = parseXKeysLines(lines, 'deadbeef')
		const snap = poll.snapshot
		assert.equal(parseXKeysLines(['XKE_ab12ab12=-9223372036854775808'], 'ab12ab12', poll), poll)
		assert.throws(() => parseXKeysLines(['XKE_ab12ab12=42'], 'ab12ab12', poll), /missing X-key snapshot/)
		assert.equal(snap.pageNumber, '3004')
		assert.equal(snap.pageName, 'A1-S04 Chambre')
		assert.equal(snap.guiUser, 'steve')
		assert.equal(snap.slots.length, 16)

		assert.deepEqual(snap.slots[0], {
			index: 1,
			executor: 291,
			assigned: true,
			name: 'Strobe Bump',
			label: 'Strobe Bump',
			keyFunc: 'Flash',
			active: true,
			bgcolor: 0xffdd00,
		})
		assert.equal(snap.slots[1].assigned, false)
		assert.equal(snap.slots[1].label, 'X2')
		assert.equal(snap.slots[8].executor, 191)
		assert.equal(snap.slots[8].assigned, true)
		assert.equal(snap.slots[8].bgcolor, 0x102040)

		assert.equal(contrastTextColor(0xffdd00), 0x000000)
		assert.equal(contrastTextColor(0x102040), 0xffffff)

		const defs = getVariableDefinitions()
		assert.equal(Object.keys(defs).length, 2 + 16 * 4)
		const vars = snapshotToVariableValues(snap)
		assert.equal(vars.page_number, '3004')
		assert.equal(vars.page_name, 'A1-S04 Chambre')
		assert.equal(vars.x1_label, 'Strobe Bump')
		assert.equal(vars.x1_key, 'Flash')
		assert.equal(vars.x1_active, 'on')
		assert.equal(vars.x2_label, 'X2')
		assert.equal(vars.x2_name, '')
		assert.equal(vars.x2_active, 'off')
		assert.notEqual(snapshotSignature(snap), snapshotSignature(emptyXKeysSnapshot()))
	})

	void it('updates variables and feedbacks on change and skips redundant updates when unchanged', async () => {
		const { instance, variableUpdates, feedbackChecks } = createTestInstance()
		const priv = instance as unknown as InternalInstance

		let payload = (n: string, cmd: string) => {
			const end = `XKE_${n}=123`
			if (cmd.includes('h~=123')) return [end]
			return [`XKR_${n}=3004\tA1-S04 Chambre`, `XKR_${n}=1\tBlinder\tTemp\t1\tff0000`, end]
		}
		const fakeTerm: FakeTerminal = {
			ready: true,
			send: () => {},
			query: async () => {
				throw new Error('unused')
			},
			queryLines: async (cmd) => {
				const m = cmd.match(/local n,T,p='([A-Za-z0-9]+)'/)
				assert.ok(m)
				return payload(m[1], cmd)
			},
			start: () => {},
			stop: () => {},
		}
		priv.terminal = fakeTerm

		await priv.pollXKeys(fakeTerm)
		assert.equal(variableUpdates.length, 1)
		assert.equal(feedbackChecks.length, 1)
		assert.equal(variableUpdates[0].x1_label, 'Blinder')
		assert.equal(instance.getXKeySlot(1)?.active, true)
		assert.equal(instance.getXKeySlot(1)?.bgcolor, 0xff0000)

		// Identical second poll must NOT re-emit variables or feedbacks.
		await priv.pollXKeys(fakeTerm)
		assert.equal(variableUpdates.length, 1)
		assert.equal(feedbackChecks.length, 1)

		// Changed state triggers update.
		payload = (n: string) => [`XKR_${n}=3004\tA1-S04 Chambre`, `XKR_${n}=1\tBlinder\tTemp\t0\tff0000`, `XKE_${n}=456`]
		await priv.pollXKeys(fakeTerm)
		assert.equal(variableUpdates.length, 2)
		assert.equal(feedbackChecks.length, 2)
		assert.equal(instance.getXKeySlot(1)?.active, false)
		await instance.destroy()
	})

	void it('uses the assigned PNG color with its tint when the Appearance background is transparent', async () => {
		const { instance } = createTestInstance()
		const priv = instance as unknown as {
			terminal: FakeTerminal
			pollXKeys: (term: FakeTerminal) => Promise<void>
		}
		const imageData = new PNG({ width: 2, height: 1 })
		imageData.data = Buffer.from([200, 100, 50, 255, 0, 0, 0, 0])
		const png = PNG.sync.write(imageData)
		let downloads = 0
		const fakeTerm: FakeTerminal = {
			ready: true,
			send: () => {},
			query: async () => {
				throw new Error('unused')
			},
			queryLines: async (cmd) => {
				const poll = cmd.match(/local n,T,p='([a-z0-9]+)'/)
				if (poll) {
					const [, nonce] = poll
					const image = `Image 3.5030\t${png.length}\tBlue.png`
					return [
						`XKR_${nonce}=3000\tPage 3000`,
						`XKR_${nonce}=1\tMacro A\tGo+\t0\t\t${image}\tffffff`,
						`XKR_${nonce}=2\tMacro B\tGo+\t0\t\t${image}\t80ffff`,
						`XKR_${nonce}=3\tMacro C\tGo+\t0\t0a141e\t${image}\tffffff`,
						`XKE_${nonce}=123`,
					]
				}
				const request = cmd.match(/local n='([a-f0-9]+)'/)
				assert.ok(request)
				assert.ok(cmd.includes("ObjectList('Image 3.5030')"))
				downloads++
				const hex = png.toString('hex')
				return [`XKC_${request[1]}=${hex.slice(0, 20)}`, `XKC_${request[1]}=${hex.slice(20)}`]
			},
			start: () => {},
			stop: () => {},
		}
		priv.terminal = fakeTerm

		await priv.pollXKeys(fakeTerm)
		assert.equal(instance.getXKeySlot(1)?.bgcolor, 0xc86432)
		assert.equal(instance.getXKeySlot(2)?.bgcolor, 0x646432)
		assert.equal(instance.getXKeySlot(3)?.bgcolor, 0x0a141e)
		await priv.pollXKeys(fakeTerm)
		assert.equal(downloads, 1)
		await instance.destroy()
	})
})

void describe('UpdatePresets', () => {
	void it('assigns globally unique preset IDs, renders live X-key previews without previewStyle, and organizes Programming subsections', () => {
		let capturedStructure: CompanionPresetSection[] = []
		let capturedPresets: CompanionPresetDefinitions<ModuleSchema> = {}
		const fakeSelf = {
			label: 'ma3_keys',
			setPresetDefinitions: (
				structure: CompanionPresetSection[],
				presets: CompanionPresetDefinitions<ModuleSchema>,
			) => {
				capturedStructure = structure
				capturedPresets = presets
			},
		} as unknown as ModuleInstance

		UpdatePresets(fakeSelf)

		const seen = new Set<string>()
		for (const section of capturedStructure) {
			for (const def of section.definitions) {
				assert.equal(typeof def, 'object')
				if (typeof def === 'object' && def.type === 'simple') {
					for (const presetId of def.presets) {
						assert.ok(presetId in capturedPresets, `missing preset definition for ${presetId}`)
						assert.ok(!seen.has(presetId), `duplicate presetId "${presetId}" breaks Companion drag-and-drop`)
						seen.add(presetId)
					}
				}
			}
		}
		assert.equal(seen.size, Object.keys(capturedPresets).length, 'every defined preset must be referenced once')

		// Live X-key presets must not set previewStyle so Companion renders live variables/feedbacks in the picker.
		const x1 = capturedPresets['xkey_live_1']
		assert.ok(x1 && x1.type === 'simple')
		assert.equal(x1.previewStyle, undefined)
		assert.equal(x1.style.text, '$(ma3_keys:x1_label)')
		const pageDisplay = capturedPresets['xkey_page_display']
		assert.ok(pageDisplay && pageDisplay.type === 'simple')
		assert.equal(pageDisplay.previewStyle, undefined)

		const prog = capturedStructure.find((s) => s.id === 'programming')
		assert.ok(prog, 'missing programming section')
		const getGroup = (id: string) => {
			const g = prog.definitions.find((d) => typeof d === 'object' && d.id === id)
			assert.ok(g && typeof g === 'object' && g.type === 'simple', `missing group ${id}`)
			return g.presets
		}
		assert.deepEqual(getGroup('numbers_syntax'), [
			'key_NUM0',
			'key_NUM1',
			'key_NUM2',
			'key_NUM3',
			'key_NUM4',
			'key_NUM5',
			'key_NUM6',
			'key_NUM7',
			'key_NUM8',
			'key_NUM9',
			'key_SLASH',
			'key_PLUS',
			'key_MINUS',
			'key_DOT',
			'key_THRU',
			'key_IF',
			'key_AT',
		])
		const commands = getGroup('commands')
		assert.ok(commands.includes('key_STORE'))
		assert.ok(commands.includes('key_ON'))
		assert.ok(commands.includes('key_OFF'))
		assert.ok(commands.includes('key_GOTO'))

		const objects = getGroup('objects')
		assert.ok(objects.includes('key_FIXTURE'))
		assert.ok(!objects.includes('key_ON'))
		assert.ok(!objects.includes('key_OFF'))
		assert.ok(!objects.includes('key_GOTO'))

		// Duplicated X-keys and encoders are excluded from presets.
		assert.equal(capturedPresets['key_X1'], undefined)
		assert.equal(capturedPresets['key_ENCODER_INSIDE1'], undefined)

		// Uniform fixed text sizing across all presets (no 'auto'), and MA logo icon on key_MA.
		for (const [id, def] of Object.entries(capturedPresets)) {
			assert.ok(def && def.type === 'simple')
			assert.equal(typeof def.style.size, 'number', `expected fixed numeric text size on ${id}`)
		}
		const maPreset = capturedPresets['key_MA']
		assert.ok(maPreset && maPreset.type === 'simple')
		assert.equal(maPreset.style.text, '')
		assert.ok(typeof maPreset.style.png64 === 'string' && maPreset.style.png64.length > 100)
	})
})
