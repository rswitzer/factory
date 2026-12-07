/** How many pages a list of `total` items needs at `perPage` items a page. */
export function pageCount(total, perPage) {
  return Math.floor(total / perPage) + 1;
}
