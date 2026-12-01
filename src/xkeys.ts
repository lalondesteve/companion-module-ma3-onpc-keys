// grandMA3 X-Keys live state model, Lua polling query builder, and response parser.
// On grandMA3 consoles and onPC:
//   X1..X8  = Executors 291..298 (upper row)
//   X9..X16 = Executors 191..198 (lower row)

export const XKEY_EXECUTORS: readonly number[] = [
	291, 292, 293, 294, 295, 296, 297, 298, 191, 192, 193, 194, 195, 196, 197, 198,
]

export const XKEY_COUNT = XKEY_EXECUTORS.length

export type XKeyImage = {
	address: string
	fileSize: number
	fileName: string
	tint: number
}

export type XKeySlot = {
	/** 1..16 */
	index: number
	/** Executor number: 291..298 for X1..X8, 191..198 for X9..X16. */
	executor: number
	assigned: boolean
	/** Assigned object name (or executor name); empty when unassigned. */
	name: string
	/** Button label: assigned name if present, otherwise "X1".."X16". */
	label: string
	/** Key action (e.g. "Go+", "Flash", "Temp", "Toggle"); empty when unassigned. */
	keyFunc: string
	/** Whether the assigned object currently has active playback. */
	active: boolean
	/** 24-bit RGB color from the assigned object's Appearance. */
	bgcolor?: number
	image?: XKeyImage
}

export type XKeysSnapshot = {
	pageNumber: string
	pageName: string
	/** Active GUI user on Display 1 (from Root().Temp.Cmdlines[1].USER.Name), if detected. */
	guiUser: string
	/** Always length 16: slots[0] is X1 .. slots[15] is X16. */
	slots: XKeySlot[]
}

export function emptyXKeysSnapshot(): XKeysSnapshot {
	return {
		pageNumber: '',
		pageName: '',
		guiUser: '',
		slots: XKEY_EXECUTORS.map((executor, idx) => ({
			index: idx + 1,
			executor,
			assigned: false,
			name: '',
			label: `X${idx + 1}`,
			keyFunc: '',
			active: false,
		})),
	}
}

const NONCE_RE = /^[A-Za-z0-9]+$/
const FINGERPRINT_RE = /^-?\d{1,19}$/

/**
 * MA3 logs every Printf. Send the page and slot rows only when their fingerprint changes.
 * The first XKR row is the page header. The XKE line always carries the current fingerprint.
 */
export function buildXKeysPollLua(nonce: string, fingerprint?: string): string {
	if (!NONCE_RE.test(nonce)) throw new Error(`invalid poll nonce "${nonce}"`)
	if (fingerprint !== undefined && !FINGERPRINT_RE.test(fingerprint)) throw new Error('invalid X-key fingerprint')
	return (
		`Lua "local n,T,p='${nonce}',string.char(9),CurrentExecPage() ` +
		`local function c(s)return tostring(s or ''):gsub('%c',' ')end ` +
		`local f,x=string.format,'%02x%02x%02x' local u=(Root().Temp.Cmdlines[1]or{}).USER ` +
		`local r={c(p and p.No)..T..c(p and p.Name)..T..c(u and u.Name)} ` +
		`for i=1,16 do local e=GetExecutor(i+(i<9 and 290 or 182)) local o=e and e.Object if o then ` +
		`local a,h,j=o.Appearance,'','' if a then if a.BackAlpha>0 then h=f(x,a.BackR,a.BackG,a.BackB) ` +
		`elseif a.ImageAlpha>0 then local m=a.Image if m and m:GetClass()=='UserImage' then ` +
		`j=T..m:ToAddr()..T..c(m.FileSize)..T..c(m.FileName)..T..f(x,a.ImageR,a.ImageG,a.ImageB) end end end ` +
		`local v=o.IsRunningPlayback or o.HasActivePlayback ` +
		`r[#r+1]=i..T..c(o.Name or e.Name)..T..c(e:Get('KEYPRESS',Enums.Roles.Display))` +
		`..T..(v and v(o) and 1 or 0)..T..h..j end end ` +
		`local h=0 for b in table.concat(r,T):gmatch('.')do h=(h~b:byte())*1099511628211 end ` +
		`if h~=${fingerprint ?? 'nil'} then for i=1,#r do Printf('XKR_'..n..'='..r[i])end end Printf('XKE_'..n..'='..h)"`
	)
}

export type XKeysPoll = { fingerprint: string; snapshot: XKeysSnapshot }

export function parseXKeysLines(lines: readonly string[], nonce: string, previous?: XKeysPoll): XKeysPoll {
	const end = lines.at(-1)?.match(new RegExp(`XKE_${nonce}=(-?\\d{1,19})$`))
	if (!end) throw new Error('missing X-key fingerprint')
	const fingerprint = end[1]
	const prefix = `XKR_${nonce}=`
	const rows = lines.flatMap((line) => {
		const start = line.indexOf(prefix)
		return start === -1 ? [] : [line.slice(start + prefix.length)]
	})
	const [header, ...slots] = rows
	if (header === undefined) {
		if (previous?.fingerprint === fingerprint) return previous
		throw new Error('missing X-key snapshot')
	}
	const snap = emptyXKeysSnapshot()
	const [pageNo = '', pageName = '', guiUser = ''] = header.split('\t')
	snap.pageNumber = pageNo.trim()
	snap.pageName = pageName.trim()
	snap.guiUser = guiUser.trim()
	for (const row of slots) {
		const [idxStr = '', rawName = '', rawKey = '', activeStr = '', hex = '', address, size, fileName, tint] =
			row.split('\t')
		const idx = Number.parseInt(idxStr, 10)
		if (!Number.isInteger(idx) || idx < 1 || idx > XKEY_COUNT) continue
		const name = rawName.trim()
		const slot = snap.slots[idx - 1]
		slot.assigned = true
		slot.name = name
		slot.label = name || `X${idx}`
		slot.keyFunc = rawKey.trim()
		slot.active = activeStr.trim() === '1'
		const cleanHex = hex.trim()
		if (/^[0-9a-fA-F]{6}$/.test(cleanHex)) {
			slot.bgcolor = Number.parseInt(cleanHex, 16)
		} else if (address && size && fileName && tint && /^[0-9a-fA-F]{6}$/.test(tint)) {
			slot.image = { address, fileSize: Number(size), fileName, tint: Number.parseInt(tint, 16) }
		}
	}
	return { fingerprint, snapshot: snap }
}

/** Pick black or white text for best contrast on a 24-bit RGB background color. */
export function contrastTextColor(bgcolor: number): number {
	const r = (bgcolor >> 16) & 0xff
	const g = (bgcolor >> 8) & 0xff
	const b = bgcolor & 0xff
	return 0.299 * r + 0.587 * g + 0.114 * b > 160 ? 0x000000 : 0xffffff
}

/** Stable serialization for detecting state changes before notifying Companion. */
export function snapshotSignature(snap: XKeysSnapshot): string {
	return (
		`${snap.pageNumber}\t${snap.pageName}\n` +
		snap.slots
			.map((s) => `${s.assigned ? 1 : 0}\t${s.name}\t${s.keyFunc}\t${s.active ? 1 : 0}\t${s.bgcolor ?? ''}`)
			.join('\n')
	)
}
