// How much a read may keep, so a file from a user can't exhaust memory.

/** Cells kept across the sheets read. */
export const MAX_CELLS = 5_000_000

/**
 * Rows get a value for every column, also where the file has none, so one
 * cell far to the right makes every row wide: 3,000 short rows and a cell
 * in column XFD are 49 million values. Refused when the values are many
 * more than what the file holds.
 */
export function checkSpread(values, stored, maxCells = MAX_CELLS) {
  if (values <= Math.max(maxCells, stored * 20)) return
  throw new Error(`These rows would have ${values} values, but the sheet holds only ${stored}: one of them is much wider than the others. Pass { maxCells } to get them anyway.`)
}
