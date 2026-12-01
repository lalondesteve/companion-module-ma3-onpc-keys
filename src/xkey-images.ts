import { randomBytes } from 'node:crypto'
import { PNG } from 'pngjs'
import type { TerminalSession } from './terminal.js'
import type { XKeyImage, XKeysSnapshot } from './xkeys.js'

const MAX_IMAGE_BYTES = 64 * 1024
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024
const CACHE_LIMIT = 128
const CACHE_TTL_MS = 5 * 60 * 1000
const RETRY_DELAY_MS = 30 * 1000

function imageKey(image: XKeyImage): string {
	return `${image.address}\t${image.fileSize}\t${image.fileName}`
}

function isSupported(image: XKeyImage): boolean {
	return (
		/^Image \d+\.\d+$/.test(image.address) &&
		!/[\\/:]/.test(image.fileName) &&
		/\.png$/i.test(image.fileName) &&
		Number.isInteger(image.fileSize) &&
		image.fileSize > 0 &&
		image.fileSize <= MAX_IMAGE_BYTES
	)
}

function buildImageQuery(nonce: string, image: XKeyImage): string {
	// The Lua FileContent property stops at the first NUL. Export the binary to a unique folder,
	// read it on the MA3 side, then remove the PNG and XML before sending the bytes to Companion.
	return (
		`Lua "local n='${nonce}' local function read() ` +
		`local m=ObjectList('${image.address}')[1] if not m or m:GetClass()~='UserImage' then return end ` +
		`local name=m.FileName if not name or name:find('[/:%c'..string.char(92)..']') or name:sub(-4):lower()~='.png' or m.FileSize~=${image.fileSize} then return end ` +
		`local dir=GetPath(Enums.PathType.Temp)..'/companion-ma3-appearance-'..n ` +
		`CreateDirectoryRecursive(dir) pcall(m.Export,m,dir,'image.xml') ` +
		`local path=dir..'/'..name local f=io.open(path,'rb') local s if f then s=f:read(${image.fileSize + 1}) f:close() end ` +
		`os.remove(path) os.remove(dir..'/image.xml') os.remove(dir) ` +
		`if not s or #s~=${image.fileSize} then return end ` +
		`for i=1,#s,440 do local h=s:sub(i,i+439):gsub('.',function(b) return string.format('%02x',b:byte()) end) ` +
		`Printf('XKC_'..n..'='..h) end end pcall(read) Printf('XKD_'..n)"`
	)
}

function readPngColor(bytes: Buffer): number | undefined {
	if (bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return undefined
	const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20)
	if (pixels === 0 || pixels > MAX_IMAGE_PIXELS) return undefined
	const { data } = PNG.sync.read(bytes)
	let red = 0
	let green = 0
	let blue = 0
	let weight = 0
	for (let i = 0; i < data.length; i += 4) {
		const alpha = data[i + 3]
		red += data[i] * alpha
		green += data[i + 1] * alpha
		blue += data[i + 2] * alpha
		weight += alpha
	}
	if (weight === 0) return undefined
	return (Math.round(red / weight) << 16) | (Math.round(green / weight) << 8) | Math.round(blue / weight)
}

function tintColor(color: number, tint: number): number {
	const red = Math.round((((color >> 16) & 0xff) * ((tint >> 16) & 0xff)) / 255)
	const green = Math.round((((color >> 8) & 0xff) * ((tint >> 8) & 0xff)) / 255)
	const blue = Math.round(((color & 0xff) * (tint & 0xff)) / 255)
	return (red << 16) | (green << 8) | blue
}

export class XKeyAppearanceImages {
	private cache = new Map<string, { color?: number; expiresAt: number }>()

	withColors(snapshot: XKeysSnapshot): XKeysSnapshot {
		const slots = snapshot.slots.map((slot) => {
			if (!slot.image || slot.bgcolor !== undefined) return slot
			const color = this.cache.get(imageKey(slot.image))?.color
			return color === undefined ? slot : { ...slot, bgcolor: tintColor(color, slot.image.tint) }
		})
		return { ...snapshot, slots }
	}

	async refreshOne(term: TerminalSession, snapshot: XKeysSnapshot): Promise<boolean> {
		const now = Date.now()
		const image = snapshot.slots.find(
			({ image }) => image && isSupported(image) && (this.cache.get(imageKey(image))?.expiresAt ?? 0) <= now,
		)?.image
		if (!image) return false

		const key = imageKey(image)
		const nonce = randomBytes(8).toString('hex')
		const chunk = new RegExp(`XKC_${nonce}=([a-f0-9]+)$`)
		let color: number | undefined
		let failed = false
		try {
			const lines = await term.queryLines(buildImageQuery(nonce, image), chunk, new RegExp(`XKD_${nonce}$`), 2500)
			const hex = lines.map((line) => line.match(chunk)?.[1] ?? '').join('')
			if (hex.length === image.fileSize * 2) color = readPngColor(Buffer.from(hex, 'hex'))
			else failed = true
		} catch {
			failed = true
		}

		if (failed) color = this.cache.get(key)?.color
		this.cache.delete(key)
		this.cache.set(key, { color, expiresAt: Date.now() + (failed ? RETRY_DELAY_MS : CACHE_TTL_MS) })
		if (this.cache.size > CACHE_LIMIT) {
			const oldest = this.cache.keys().next().value
			if (oldest !== undefined) this.cache.delete(oldest)
		}
		return true
	}
}
