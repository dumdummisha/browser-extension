// Chrome's manifest version contract: one to four dot-separated integers, each from 0 to 65535, without leading zeros
// and not all zero. The build checks the version it writes into the manifest with it (store/store-archive.ts), and the
// service worker the versions it reads back from its folder and its reload record (service-worker/folder-version.ts,
// service-worker/reload-record.ts), so it imports nothing a browser lacks.
const VERSION_PARTS_MAX = 4
const VERSION_PART_MAX = 65_535
const VERSION_PART = /^(?:0|[1-9]\d*)$/u

// What makes version no Chrome manifest version, or null when it is one.
export const chromeVersionProblem = (version: string): string | null => {
  const parts = version.split('.')
  if (parts.length > VERSION_PARTS_MAX) {
    return `${version} has more than ${VERSION_PARTS_MAX} parts`
  }

  if (!parts.every((part) => VERSION_PART.test(part) && Number(part) <= VERSION_PART_MAX)) {
    return `${version} is not dot-separated integers from 0 to ${VERSION_PART_MAX} without leading zeros`
  }

  return parts.every((part) => part === '0') ? `${version} is all zeros` : null
}
