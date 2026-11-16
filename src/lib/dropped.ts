/**
 * Works out what a drop (or a file picker) handed us. A drop can be loose ride
 * files, Apple Health's export.zip, or the folder a Mac makes when Safari
 * unzips that export on download.
 */

export type DroppedFile = {
  /** Path as dropped: "ride.fit", or "apple_health_export/workout-routes/route_x.gpx". */
  path: string
  file: File
}

export type Sorted = {
  /** An unzipped Apple Health export: its route files and its export.xml. */
  apple: { name: string; files: DroppedFile[] } | null
  zips: File[]
  rides: File[]
  /** Sentences for the rider about anything we couldn't use. */
  problems: string[]
}

/** More loose ride files than this in one folder is almost certainly a mistake. */
const MAX_LOOSE = 25
/** Stop walking a folder after this many files, so dropping a whole disk can't hang the page. */
const MAX_WALK = 20_000

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const ext = (path: string) => (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? '').toLowerCase()

export const isRoutePath = (path: string) => /workout-routes\/[^/]+\.gpx$/i.test(path)
/** The main file is export.xml in English, but its name follows the phone's language. */
export const isExportXmlPath = (path: string) => /\.xml$/i.test(path) && !/cda/i.test(baseName(path))
const isZip = (file: File) => /\.zip$/i.test(file.name) || file.type === 'application/zip'

/** Files from an <input>, including one that picks a whole folder. */
export function fromInput(files: Iterable<File>): DroppedFile[] {
  return [...files].map((file) => ({ path: file.webkitRelativePath || file.name, file }))
}

/**
 * Everything in a drop, with folders walked. The entries have to be taken out
 * of the event before the first await, or the browser forgets them.
 */
export function readDrop(data: DataTransfer): Promise<DroppedFile[]> {
  const roots: (FileSystemEntry | File)[] = []
  for (const item of [...(data.items ?? [])]) {
    if (item.kind !== 'file') continue
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
    const file = entry ? null : item.getAsFile()
    if (entry) roots.push(entry)
    else if (file) roots.push(file)
  }
  if (roots.length === 0) return Promise.resolve(fromInput(data.files))
  return walk(roots)
}

async function walk(roots: (FileSystemEntry | File)[]): Promise<DroppedFile[]> {
  const out: DroppedFile[] = []
  let seen = 0
  const visit = async (entry: FileSystemEntry, top: boolean): Promise<void> => {
    if (seen >= MAX_WALK || entry.name.startsWith('.')) return
    if (entry.isFile) {
      seen++
      // Inside a folder, only open what we can read: an export also holds hundreds of other files.
      if (!top && !['gpx', 'fit', 'xml', 'zip'].includes(ext(entry.name))) return
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
      out.push({ path: entry.fullPath.replace(/^\//, '') || file.name, file })
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      // readEntries hands back a batch at a time, and an empty batch when it is done.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
        if (batch.length === 0) break
        for (const child of batch) await visit(child, false)
      }
    }
  }
  for (const root of roots) {
    if (root instanceof File) out.push({ path: root.name, file: root })
    else await visit(root, true).catch(() => undefined)
  }
  return out
}

/** Splits a drop into an Apple export folder, export zips and single ride files. */
export function sortDrop(dropped: DroppedFile[]): Sorted {
  const problems: string[] = []
  const inFolder = dropped.filter((f) => f.path.includes('/'))
  const loose = dropped.filter((f) => !f.path.includes('/'))

  let apple: Sorted['apple'] = null
  const routes = inFolder.filter((f) => isRoutePath(f.path))
  if (routes.length > 0) {
    // export.xml sits beside the workout-routes folder.
    const home = routes[0].path.slice(0, routes[0].path.toLowerCase().lastIndexOf('workout-routes/'))
    const xml = inFolder.filter((f) => isExportXmlPath(f.path) && f.path.startsWith(home) && !f.path.slice(home.length).includes('/'))
    const name = home.replace(/\/$/, '') || 'workout-routes'
    apple = { name: baseName(name), files: [...routes, ...xml] }
  }

  const zips = loose.filter((f) => isZip(f.file)).map((f) => f.file)
  const rides = loose.filter((f) => !isZip(f.file)).map((f) => f.file)
  if (!apple) {
    // A plain folder of rides: take the ride files in it, and say so if there were none.
    const inside = inFolder.filter((f) => ['gpx', 'fit'].includes(ext(f.path)))
    rides.push(...inside.slice(0, MAX_LOOSE).map((f) => f.file))
    if (inside.length > MAX_LOOSE) {
      problems.push(`That folder has ${inside.length} ride files. I added the first ${MAX_LOOSE}; drop the rest in smaller batches.`)
    }
  }
  if (dropped.length === 0 || (!apple && zips.length === 0 && rides.length === 0)) {
    problems.push("I couldn't find a ride in that. I can read .FIT and .GPX files, Apple Health's export.zip, or the folder it unzips to.")
  }
  return { apple, zips, rides, problems }
}
