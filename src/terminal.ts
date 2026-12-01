import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

type Log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void

const LOGIN_TIMEOUT_MS = 10000
const DEFAULT_RESTART_DELAY_MS = 3000
// Prompt the terminal prints once logged in, e.g. "Admin[Fixture]>" or "Admin@ShowData>".
const PROMPT = /[A-Za-z0-9_ .-]+(\[[^\]]*\]|@\S*)>/
const HOST_RE = /^[A-Za-z0-9.:_-]+$/

/** Compare version strings like "2.10.0.0" vs "2.5.1.1" numerically descending. */
export function compareVersionsDesc(a: string, b: string): number {
	const pa = (a.match(/\d+/g) ?? []).map(Number)
	const pb = (b.match(/\d+/g) ?? []).map(Number)
	const len = Math.max(pa.length, pb.length)
	for (let i = 0; i < len; i++) {
		const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
		if (diff !== 0) return diff
	}
	return b.localeCompare(a)
}

/**
 * Resolve the grandMA3 Terminal executable path. When `configured` is blank, scans standard
 * install locations and returns the newest installed version, or `undefined` if none is found.
 */
export function resolveTerminalPath(
	configured: string,
	platform: NodeJS.Platform = process.platform,
	searchDirs?: readonly string[],
): string | undefined {
	const explicit = configured.trim()
	if (explicit !== '') return explicit

	if (platform === 'darwin') {
		const dirs = searchDirs ?? ['/Applications', join(homedir(), 'Applications')]
		const candidates: Array<{ name: string; exe: string }> = []
		for (const dir of dirs) {
			let entries: string[]
			try {
				entries = readdirSync(dir)
			} catch {
				continue
			}
			for (const entry of entries) {
				if (!/^grandMA3 Terminal.*\.app$/i.test(entry)) continue
				const exe = join(dir, entry, 'Contents', 'MacOS', 'app_terminal')
				if (existsSync(exe)) candidates.push({ name: entry, exe })
			}
		}
		candidates.sort((a, b) => compareVersionsDesc(a.name, b.name))
		return candidates[0]?.exe
	}

	if (platform === 'win32') {
		const dirs = searchDirs ?? ['C:\\Program Files\\MALightingTechnology']
		const candidates: Array<{ name: string; exe: string }> = []
		for (const dir of dirs) {
			let entries: string[]
			try {
				entries = readdirSync(dir)
			} catch {
				continue
			}
			for (const entry of entries) {
				if (!/^gma3_/i.test(entry)) continue
				for (const rel of [
					join(dir, entry, 'shared', 'bin', 'app_terminal.exe'),
					join(dir, entry, 'bin', 'app_terminal.exe'),
					join(dir, entry, 'app_terminal.exe'),
				]) {
					if (existsSync(rel)) {
						candidates.push({ name: entry, exe: rel })
						break
					}
				}
			}
		}
		candidates.sort((a, b) => compareVersionsDesc(a.name, b.name))
		return candidates[0]?.exe
	}

	return undefined
}

/**
 * A long-lived grandMA3 Terminal (app_terminal) session logged in with "cmdline <host>".
 * Commands are written one per line; the terminal prints a command's output only when the
 * next line arrives, so every command is followed by a blank line.
 */
export class TerminalSession {
	private proc: ChildProcessWithoutNullStreams | undefined
	private buffer = ''
	private listeners = new Set<(line: string) => void>()
	private cancelers = new Set<(reason: Error) => void>()
	private restartTimer: NodeJS.Timeout | undefined
	private stopped = false
	private readyPromise: Promise<void> | undefined
	ready = false

	constructor(
		private path: string,
		private host: string,
		private log: Log,
		private onState: (ready: boolean, reason?: string) => void,
		private restartDelayMs = DEFAULT_RESTART_DELAY_MS,
	) {}

	start(): void {
		this.stopped = false
		this.spawn()
	}

	stop(): void {
		this.stopped = true
		clearTimeout(this.restartTimer)
		this.restartTimer = undefined
		const proc = this.proc
		this.proc = undefined
		this.ready = false
		this.readyPromise = undefined
		for (const cancel of [...this.cancelers]) cancel(new Error('grandMA3 Terminal stopped'))
		if (proc) {
			proc.stdin.end('exit\n')
			setTimeout(() => proc.kill(), 500).unref()
		}
	}

	/** Resolves once logged in, or rejects if the session is not up. */
	async whenReady(): Promise<void> {
		if (this.ready) return
		if (!this.readyPromise) throw new Error('grandMA3 Terminal is not connected')
		return this.readyPromise
	}

	/** Run a command without waiting for its output. */
	send(command: string): void {
		if (!this.proc || !this.ready) throw new Error('grandMA3 Terminal is not connected')
		if (/[\r\n]/.test(command)) throw new Error('terminal command must be a single line')
		this.proc.stdin.write(`${command}\n\n`)
	}

	/** Run a command and wait for an output line that matches. */
	async query(command: string, match: RegExp, timeoutMs = 3000): Promise<RegExpMatchArray> {
		await this.whenReady()
		return new Promise((resolve, reject) => {
			const done = (fn: () => void) => {
				clearTimeout(timer)
				this.listeners.delete(onLine)
				this.cancelers.delete(onCancel)
				fn()
			}
			const onLine = (line: string) => {
				const m = line.match(match)
				if (m) done(() => resolve(m))
			}
			const onCancel = (err: Error) => done(() => reject(err))
			const timer = setTimeout(() => done(() => reject(new Error('no answer from grandMA3 Terminal'))), timeoutMs)
			this.listeners.add(onLine)
			this.cancelers.add(onCancel)
			try {
				this.send(command)
			} catch (e) {
				done(() => reject(e instanceof Error ? e : new Error(String(e))))
			}
		})
	}

	/** Run a command and collect all output lines matching `collect` until a line matches `end`. */
	async queryLines(command: string, collect: RegExp, end: RegExp, timeoutMs = 3000): Promise<string[]> {
		await this.whenReady()
		return new Promise((resolve, reject) => {
			const collected: string[] = []
			const done = (fn: () => void) => {
				clearTimeout(timer)
				this.listeners.delete(onLine)
				this.cancelers.delete(onCancel)
				fn()
			}
			const onLine = (line: string) => {
				if (collect.test(line)) collected.push(line)
				if (end.test(line)) done(() => resolve(collected))
			}
			const onCancel = (err: Error) => done(() => reject(err))
			const timer = setTimeout(() => done(() => reject(new Error('no answer from grandMA3 Terminal'))), timeoutMs)
			this.listeners.add(onLine)
			this.cancelers.add(onCancel)
			try {
				this.send(command)
			} catch (e) {
				done(() => reject(e instanceof Error ? e : new Error(String(e))))
			}
		})
	}

	private spawn(): void {
		const host = this.host.trim()
		if (!HOST_RE.test(host)) {
			this.ready = false
			this.onState(false, `invalid onPC host "${this.host}"`)
			return
		}
		let proc: ChildProcessWithoutNullStreams
		try {
			proc = spawn(this.path, [], { stdio: 'pipe' })
		} catch (e) {
			this.fail(`cannot start grandMA3 Terminal: ${(e as Error).message}`)
			return
		}
		this.proc = proc
		this.buffer = ''
		this.ready = false

		let loggedIn: () => void = () => {}
		let loginFailed: (e: Error) => void = () => {}
		this.readyPromise = new Promise<void>((resolve, reject) => {
			loggedIn = resolve
			loginFailed = reject
		})
		this.readyPromise.catch(() => {})
		const loginTimer = setTimeout(() => {
			if (proc !== this.proc) return
			loginFailed(new Error('grandMA3 Terminal login timed out'))
			this.fail(`could not log in to onPC at ${host}`)
			proc.kill()
		}, LOGIN_TIMEOUT_MS)

		const onData = (chunk: Buffer) => {
			if (proc !== this.proc) return
			// eslint-disable-next-line no-control-regex
			this.buffer += chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '')
			const lines = this.buffer.split(/\r?\n/)
			this.buffer = lines.pop() ?? ''
			// A prompt without a newline after it still counts for login detection.
			for (const line of [...lines, this.buffer]) {
				if (!this.ready && PROMPT.test(line)) {
					clearTimeout(loginTimer)
					this.ready = true
					this.log('info', `grandMA3 Terminal logged in to ${host}`)
					this.onState(true)
					loggedIn()
				}
			}
			for (const line of lines) for (const l of this.listeners) l(line)
		}
		const handleDown = (reason: string, err: Error) => {
			clearTimeout(loginTimer)
			loginFailed(err)
			if (proc !== this.proc) return
			this.proc = undefined
			this.fail(reason)
		}
		proc.stdout.on('data', onData)
		proc.stderr.on('data', onData)
		proc.on('error', (e) => handleDown(`grandMA3 Terminal error: ${e.message}`, e))
		proc.on('exit', (code) =>
			handleDown(`grandMA3 Terminal exited (${code ?? 'signal'})`, new Error('grandMA3 Terminal exited')),
		)
		proc.on('close', (code) =>
			handleDown(`grandMA3 Terminal exited (${code ?? 'signal'})`, new Error('grandMA3 Terminal closed')),
		)
		proc.stdin.on('error', () => {})
		proc.stdin.write(`cmdline ${host}\n`)
	}

	private fail(reason: string): void {
		const wasReady = this.ready
		this.ready = false
		for (const cancel of [...this.cancelers]) cancel(new Error(reason))
		if (wasReady || !this.stopped) this.onState(false, reason)
		if (this.stopped) return
		if (this.proc) {
			// Login timed out; the exit/close handler restarts it.
			return
		}
		clearTimeout(this.restartTimer)
		this.restartTimer = setTimeout(() => this.spawn(), this.restartDelayMs)
	}
}
