import type { SomeCompanionConfigField } from '@companion-module/base'

export type Transport = 'auto' | 'osc' | 'terminal'

export type ModuleConfig = {
	transport: Transport
	host: string
	oscPort: number
	terminalPath: string
	user: string
	display: number
	pollInterval: number
}

export type ModuleSecrets = {
	password?: string
}

export const MIN_XKEY_POLL_INTERVAL_MS = 2000

export const DEFAULT_CONFIG: ModuleConfig = {
	transport: 'terminal',
	host: '127.0.0.1',
	oscPort: 8081,
	terminalPath: '',
	user: '',
	display: 1,
	pollInterval: MIN_XKEY_POLL_INTERVAL_MS,
}

export function GetConfigFields(): SomeCompanionConfigField[] {
	return [
		{
			type: 'static-text',
			id: 'info',
			label: 'Zero console setup',
			width: 12,
			value:
				'Works out of the box with grandMA3 onPC — no OSC setup, no Web Remote, no MA3 plugins, and no ShCuts changes needed. ' +
				'Each press runs Lua Keyboard() on the chosen display (so onPC does not need focus), temporarily enabling ShCuts and cleaning up any temporary shortcut immediately. ' +
				'Leave User and Terminal executable blank to auto-detect the active onPC user and latest installed grandMA3 Terminal. ' +
				'Live X-key labels, Appearance colors, and active playback feedback work in "grandMA3 Terminal" and "OSC first" modes.',
		},
		{
			type: 'dropdown',
			id: 'transport',
			label: 'Transport',
			width: 6,
			default: DEFAULT_CONFIG.transport,
			choices: [
				{ id: 'terminal', label: 'grandMA3 Terminal (recommended — zero onPC setup)' },
				{ id: 'auto', label: 'OSC first, grandMA3 Terminal fallback' },
				{ id: 'osc', label: 'OSC only (no live feedback)' },
			],
		},
		{ type: 'textinput', id: 'host', label: 'onPC IP', width: 3, default: DEFAULT_CONFIG.host },
		{
			type: 'number',
			id: 'oscPort',
			label: 'OSC port (OSC modes)',
			width: 3,
			default: DEFAULT_CONFIG.oscPort,
			min: 1,
			max: 65535,
		},
		{
			type: 'textinput',
			id: 'user',
			label: 'grandMA3 user (blank = auto-detect)',
			width: 4,
			default: DEFAULT_CONFIG.user,
			regex: '/^$|^[A-Za-z0-9 _.-]+$/',
		},
		{
			type: 'secret-text',
			id: 'password',
			label: 'grandMA3 password (optional)',
			width: 4,
			default: '',
		},
		{
			type: 'number',
			id: 'display',
			label: 'Display number',
			width: 4,
			default: DEFAULT_CONFIG.display,
			min: 1,
			max: 99,
		},
		{
			type: 'textinput',
			id: 'terminalPath',
			label: 'grandMA3 Terminal path (blank = auto-detect)',
			width: 8,
			default: DEFAULT_CONFIG.terminalPath,
		},
		{
			type: 'number',
			id: 'pollInterval',
			label: `X-key feedback poll (ms, min ${MIN_XKEY_POLL_INTERVAL_MS}, 0 = off)`,
			width: 4,
			default: DEFAULT_CONFIG.pollInterval,
			min: 0,
			max: 60000,
		},
	]
}
