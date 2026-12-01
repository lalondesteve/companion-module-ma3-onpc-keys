import type { DropdownChoice } from '@companion-module/base'
import type ModuleInstance from './main.js'
import { XKEY_EXECUTORS, contrastTextColor } from './xkeys.js'

export type FeedbacksSchema = {
	xkey_assigned: { type: 'boolean'; options: { xkey: number } }
	xkey_active: { type: 'boolean'; options: { xkey: number } }
	xkey_appearance: { type: 'advanced'; options: { xkey: number } }
}

const XKEY_CHOICES: DropdownChoice<number>[] = XKEY_EXECUTORS.map((exec, idx) => ({
	id: idx + 1,
	label: `X${idx + 1}  (Exec ${exec})`,
}))

export function UpdateFeedbacks(self: ModuleInstance): void {
	self.setFeedbackDefinitions({
		xkey_assigned: {
			type: 'boolean',
			name: 'X-key assigned',
			description: 'True when an object is assigned to this X-key on the active page (or fixed).',
			defaultStyle: {
				bgcolor: 0x2b3a4a,
				color: 0xffffff,
			},
			options: [{ id: 'xkey', type: 'dropdown', label: 'X-key', default: 1, choices: XKEY_CHOICES }],
			callback: (feedback) => {
				const slot = self.getXKeySlot(Number(feedback.options.xkey))
				return slot?.assigned ?? false
			},
		},
		xkey_active: {
			type: 'boolean',
			name: 'X-key active / running',
			description: 'True when the sequence assigned to this X-key currently has active playback.',
			defaultStyle: {
				bgcolor: 0x008a2e,
				color: 0xffffff,
			},
			options: [{ id: 'xkey', type: 'dropdown', label: 'X-key', default: 1, choices: XKEY_CHOICES }],
			callback: (feedback) => {
				const slot = self.getXKeySlot(Number(feedback.options.xkey))
				return slot?.active ?? false
			},
		},
		xkey_appearance: {
			type: 'advanced',
			name: 'X-key Appearance color',
			description: 'Applies the grandMA3 Appearance background or PNG swatch color with contrasting text.',
			affectedProperties: ['bgcolor', 'color'],
			options: [{ id: 'xkey', type: 'dropdown', label: 'X-key', default: 1, choices: XKEY_CHOICES }],
			callback: (feedback) => {
				const slot = self.getXKeySlot(Number(feedback.options.xkey))
				if (slot?.bgcolor === undefined) return {}
				return {
					bgcolor: slot.bgcolor,
					color: contrastTextColor(slot.bgcolor),
				}
			},
		},
	})
}
