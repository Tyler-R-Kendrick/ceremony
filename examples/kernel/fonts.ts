/**
 * The font stacks the harness can be drawn in, by the name its address takes:
 * `/?font=wide`. The browser properties must hold in every one of them.
 */
export const FONT_STACKS = {
  /** Every character takes the same width. */
  fixed: 'ui-monospace, "DejaVu Sans Mono", monospace',
  /** What most pages use: a capital W takes three times what an i does. */
  proportional: 'system-ui, "Liberation Sans", sans-serif',
  /** The widest text a system is likely to have; a bold W is wider than its em. */
  wide: 'Verdana, "DejaVu Sans", "Bitstream Vera Sans", sans-serif',
} as const;

export type FontStack = keyof typeof FONT_STACKS;

export const isFontStack = (name: string): name is FontStack =>
  Object.hasOwn(FONT_STACKS, name);
