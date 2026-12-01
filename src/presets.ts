import type {
	CompanionPresetDefinition,
	CompanionPresetDefinitions,
	CompanionPresetSection,
} from '@companion-module/base'
import type { ModuleSchema } from './main.js'
import type ModuleInstance from './main.js'
import { MA_KEYS, MA_KEY_MAP, type KeyCategory, type MaKey } from './keys.js'
import { XKEY_COUNT, XKEY_EXECUTORS } from './xkeys.js'
import { MA_LOGO_PNG64 } from './icons.js'

const NUMBERS_SYNTAX_KEYS: ReadonlyArray<string> = [
	'NUM0',
	'NUM1',
	'NUM2',
	'NUM3',
	'NUM4',
	'NUM5',
	'NUM6',
	'NUM7',
	'NUM8',
	'NUM9',
	'SLASH',
	'PLUS',
	'MINUS',
	'DOT',
	'THRU',
	'IF',
	'AT',
]

const COMMAND_EXTRA_KEYS: ReadonlyArray<string> = ['ON', 'OFF', 'GOTO']
const COMMAND_EXTRA_SET = new Set<string>(COMMAND_EXTRA_KEYS)

const OTHER_PROGRAMMING_CATEGORIES: ReadonlyArray<{ id: KeyCategory; name: string }> = [
	{ id: 'playback', name: 'Playback' },
	{ id: 'modes', name: 'Modes & system' },
	{ id: 'navigation', name: 'Navigation, grid & MAtricks' },
	{ id: 'displays', name: 'onPC displays' },
	{ id: 'special_exec', name: 'Special executors' },
]

const EXECUTOR_ROWS: ReadonlyArray<{ id: string; name: string; start: number; count: number }> = [
	{ id: 'exec_100', name: 'Row 100 (101–115)', start: 101, count: 15 },
	{ id: 'exec_200', name: 'Row 200 (201–215)', start: 201, count: 15 },
	{ id: 'exec_300', name: 'Row 300 (301–315)', start: 301, count: 15 },
	{ id: 'exec_400', name: 'Row 400 (401–415)', start: 401, count: 15 },
]

const COLORS: Record<string, number> = {
	STORE: 0xb00000,
	CLEAR: 0xb08a00,
	PLEASE: 0x007a2a,
	ESC: 0x404040,
	SPECIAL_GRAND_KNOB: 0x8a0000,
}

const KEY_TEXT_SIZE_STANDARD = 16
const KEY_TEXT_SIZE_COMPACT = 14

function keyTextSize(label: string): number {
	const maxWord = Math.max(...label.split(/[\s/]+/).map((w) => w.length))
	return maxWord <= 7 && label.length <= 10 ? KEY_TEXT_SIZE_STANDARD : KEY_TEXT_SIZE_COMPACT
}

function makeKeyPreset(key: MaKey): CompanionPresetDefinition<ModuleSchema> {
	const isToggle = key.kind === 'shortcuts_toggle'
	const isMaLogo = key.id === 'MA'
	return {
		type: 'simple',
		name: key.label,
		style: {
			text: isMaLogo ? '' : key.label,
			size: keyTextSize(key.label),
			color: 0xffffff,
			bgcolor: COLORS[key.id] ?? 0x1a1a1a,
			show_topbar: false,
			...(isMaLogo ? { png64: MA_LOGO_PNG64, pngalignment: 'center:center' as const } : {}),
		},
		steps: [
			isToggle
				? {
						down: [{ actionId: 'ma_key', options: { key: key.id, phase: 'tap' } }],
						up: [],
					}
				: {
						down: [{ actionId: 'ma_key', options: { key: key.id, phase: 'down' } }],
						up: [{ actionId: 'ma_key', options: { key: key.id, phase: 'up' } }],
					},
		],
		feedbacks: [],
	}
}

export function UpdatePresets(self: ModuleInstance): void {
	const presets: CompanionPresetDefinitions<ModuleSchema> = {}
	const connLabel = self.label

	const registerKeys = (keyIds: ReadonlyArray<string>, prefix = 'key_'): string[] => {
		const ids: string[] = []
		for (const id of keyIds) {
			const key = MA_KEY_MAP.get(id)
			if (!key) continue
			const presetId = `${prefix}${id}`
			presets[presetId] = makeKeyPreset(key)
			ids.push(presetId)
		}
		return ids
	}

	// Live X-Keys presets (X1..X8 = Exec 291..298, X9..X16 = Exec 191..198).
	// Deliberately omit previewStyle so Companion renders live variables & feedbacks
	// in real time inside the Presets sidebar as well as on placed buttons.
	const liveXKeyTopIds: string[] = []
	const liveXKeyBottomIds: string[] = []
	for (let i = 1; i <= XKEY_COUNT; i++) {
		const exec = XKEY_EXECUTORS[i - 1]
		const presetId = `xkey_live_${i}`
		if (i <= 8) liveXKeyTopIds.push(presetId)
		else liveXKeyBottomIds.push(presetId)
		presets[presetId] = {
			type: 'simple',
			name: `X${i} live (Exec ${exec})`,
			style: {
				text: `$(${connLabel}:x${i}_label)`,
				size: KEY_TEXT_SIZE_COMPACT,
				color: 0xcccccc,
				bgcolor: 0x1a1a1a,
				show_topbar: false,
			},
			steps: [
				{
					down: [{ actionId: 'ma_key', options: { key: `X${i}`, phase: 'down' } }],
					up: [{ actionId: 'ma_key', options: { key: `X${i}`, phase: 'up' } }],
				},
			],
			feedbacks: [
				{
					feedbackId: 'xkey_assigned',
					options: { xkey: i },
					style: { bgcolor: 0x2b3a4a, color: 0xffffff },
				},
				{
					feedbackId: 'xkey_appearance',
					options: { xkey: i },
				},
				{
					feedbackId: 'xkey_active',
					options: { xkey: i },
					style: { bgcolor: 0x008a2e, color: 0xffffff },
				},
			],
		}
	}

	presets['xkey_page_display'] = {
		type: 'simple',
		name: 'Current Page (live)',
		style: {
			text: `Page $(${connLabel}:page_number)\\n$(${connLabel}:page_name)`,
			size: KEY_TEXT_SIZE_COMPACT,
			color: 0xffffff,
			bgcolor: 0x202020,
			show_topbar: false,
		},
		steps: [],
		feedbacks: [],
	}

	// Companion registers each preset tile with a draggable ID derived from presetId,
	// so every group must use globally unique preset IDs (e.g. xkeys_PAGE_* vs key_PAGE_*).
	const xkeysPageIds = ['xkey_page_display', ...registerKeys(['PAGE_DOWN', 'PAGE_UP'], 'xkeys_')]

	// Programming subsections (keeping key_* preset IDs stable for existing linked buttons).
	const numbersSyntaxIds = registerKeys(NUMBERS_SYNTAX_KEYS)
	const commandIds = registerKeys([
		...MA_KEYS.filter((k) => k.category === 'command').map((k) => k.id),
		...COMMAND_EXTRA_KEYS,
	])
	const objectIds = registerKeys(
		MA_KEYS.filter((k) => k.category === 'objects' && !COMMAND_EXTRA_SET.has(k.id)).map((k) => k.id),
	)
	const otherProgrammingGroups = OTHER_PROGRAMMING_CATEGORIES.map((g) => ({
		id: g.id,
		name: g.name,
		type: 'simple' as const,
		presets: registerKeys(MA_KEYS.filter((k) => k.category === g.id).map((k) => k.id)),
	}))

	const execDefinitions = EXECUTOR_ROWS.map((row) => {
		const ids: string[] = []
		for (let i = 0; i < row.count; i++) {
			const num = row.start + i
			const presetId = `exec_${num}`
			ids.push(presetId)
			presets[presetId] = {
				type: 'simple',
				name: `Exec ${num}`,
				style: {
					text: `Exec\\n${num}`,
					size: KEY_TEXT_SIZE_STANDARD,
					color: 0xffffff,
					bgcolor: 0x1a1a1a,
					show_topbar: false,
				},
				steps: [
					{
						down: [{ actionId: 'ma_exec', options: { executor: num, phase: 'down' } }],
						up: [{ actionId: 'ma_exec', options: { executor: num, phase: 'up' } }],
					},
				],
				feedbacks: [],
			}
		}
		return { id: row.id, name: row.name, type: 'simple' as const, presets: ids }
	})

	const structure: CompanionPresetSection[] = [
		{
			id: 'xkeys_live',
			name: 'X-Keys row (live feedback)',
			definitions: [
				{
					id: 'xkeys_row_top',
					name: 'Top row (X1–X8 · Exec 291–298)',
					type: 'simple',
					presets: liveXKeyTopIds,
				},
				{
					id: 'xkeys_row_bottom',
					name: 'Bottom row (X9–X16 · Exec 191–198)',
					type: 'simple',
					presets: liveXKeyBottomIds,
				},
				{
					id: 'xkeys_page',
					name: 'Page indicator & navigation',
					type: 'simple',
					presets: xkeysPageIds,
				},
			],
		},
		{
			id: 'programming',
			name: 'Programming',
			definitions: [
				{
					id: 'numbers_syntax',
					name: 'Numbers & syntax',
					type: 'simple',
					presets: numbersSyntaxIds,
				},
				{
					id: 'commands',
					name: 'Commands',
					type: 'simple',
					presets: commandIds,
				},
				{
					id: 'objects',
					name: 'Objects',
					type: 'simple',
					presets: objectIds,
				},
				...otherProgrammingGroups,
			],
		},
		{
			id: 'executors',
			name: 'Executors',
			definitions: execDefinitions,
		},
	]

	self.setPresetDefinitions(structure, presets)
}
