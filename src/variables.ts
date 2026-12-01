import type { CompanionVariableDefinitions, CompanionVariableValues } from '@companion-module/base'
import type ModuleInstance from './main.js'
import { XKEY_COUNT, XKEY_EXECUTORS, type XKeysSnapshot } from './xkeys.js'

export type VariablesSchema = CompanionVariableValues

export function getVariableDefinitions(): CompanionVariableDefinitions<VariablesSchema> {
	const defs: CompanionVariableDefinitions<VariablesSchema> = {
		page_number: { name: 'Current executor page number' },
		page_name: { name: 'Current executor page name' },
	}
	for (let i = 1; i <= XKEY_COUNT; i++) {
		const exec = XKEY_EXECUTORS[i - 1]
		defs[`x${i}_label`] = { name: `X${i} (Exec ${exec}) label (falls back to X${i})` }
		defs[`x${i}_name`] = { name: `X${i} (Exec ${exec}) assigned object name` }
		defs[`x${i}_key`] = { name: `X${i} (Exec ${exec}) key action` }
		defs[`x${i}_active`] = { name: `X${i} (Exec ${exec}) playback state (on/off)` }
	}
	return defs
}

export function snapshotToVariableValues(snap: XKeysSnapshot): VariablesSchema {
	const values: VariablesSchema = {
		page_number: snap.pageNumber,
		page_name: snap.pageName,
	}
	for (const slot of snap.slots) {
		values[`x${slot.index}_label`] = slot.label
		values[`x${slot.index}_name`] = slot.name
		values[`x${slot.index}_key`] = slot.keyFunc
		values[`x${slot.index}_active`] = slot.active ? 'on' : 'off'
	}
	return values
}

export function UpdateVariableDefinitions(self: ModuleInstance): void {
	self.setVariableDefinitions(getVariableDefinitions())
	self.setVariableValues(snapshotToVariableValues(self.getXKeysSnapshot()))
}
