"use client";
/**
 * One interface the kernel asks for, drawn by the UI SDK primitive and placed
 * by the layout whose rules were proved. It knows no provider and no route: it
 * shows a request and says which action was chosen.
 *
 * What decides the size of anything is in the style of the element itself and
 * comes from `SHEET_STYLE`, which the layout counts on, so no stylesheet of the
 * host can change it. Colours are the stylesheet's.
 */
import {
  createElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import type { InterfaceSpec } from "../kernel/ceremony.js";
import {
  measure,
  MEASURE,
  SHEET_DOMAIN,
  SHEET_STYLE,
  sheetLayout,
  type Box,
} from "../kernel/interface/sheet.js";
import {
  defineCeremonyStep,
  type CeremonyStepElement,
  type StepAnswer,
} from "./ceremony-step.js";

defineCeremonyStep();

export interface KernelStepProps {
  readonly requestId: string;
  readonly interface: InterfaceSpec;
  /** For each fact the interface shows, its words and the most they may be. */
  readonly shown: Readonly<
    Record<string, { readonly text: string; readonly longest: number }>
  >;
  /** Whether an agent may answer the request. */
  readonly agentAnswers?: boolean | undefined;
  /** Resolves to false where the answer was not taken and may be given again. */
  onAnswer(answer: StepAnswer): Promise<boolean>;
  /** Put the focus on the title, for a person whose last control is gone. */
  readonly takeFocus?: boolean | undefined;
}

/** The text size a browser starts with, which is scale 1. */
const USUAL_TEXT = 16;
/** Every printable character in ASCII but the space. */
const PRINTABLE = Array.from({ length: 94 }, (_, index) =>
  String.fromCharCode(33 + index),
);

/** What no text of the step has more or less of than the layout counts on. */
const PLAIN = {
  boxSizing: "border-box",
  margin: "0",
  padding: "0",
  borderWidth: "0",
  fontFamily: "inherit",
  fontStyle: "normal",
  fontWeight: "400",
  minWidth: "0",
  maxWidth: "none",
  minHeight: "0",
  lineHeight: String(SHEET_STYLE.line),
  letterSpacing: "normal",
  wordSpacing: "normal",
  textIndent: "0",
  textTransform: "none",
  textWrap: "wrap",
  whiteSpace: "normal",
  wordBreak: "normal",
  overflowWrap: "anywhere",
  hyphens: "manual",
} satisfies CSSProperties;

type Kind = "title" | "text" | "value" | "label" | "button";
const TAGS: Readonly<Record<Kind, string>> = {
  title: "h3",
  text: "p",
  value: "p",
  label: "label",
  button: "button",
};

/** The style of each kind of text, at one text size. */
const stylesAt = (scale: number): Readonly<Record<Kind, CSSProperties>> => {
  const { titleFont, bodyFont, button } = SHEET_STYLE;
  const text = { ...PLAIN, fontSize: `${bodyFont * scale}px` };
  return {
    title: {
      ...text,
      fontSize: `${titleFont * scale}px`,
      fontWeight: "600",
      outline: "none",
    },
    text,
    // It fills each line, as the layout counts it.
    value: { ...text, lineBreak: "anywhere" },
    label: { ...text, display: "block", height: "100%" },
    button: {
      ...text,
      display: "block",
      width: "100%",
      height: "100%",
      padding: `${button.paddingBlock}px ${button.paddingInline}px`,
      borderWidth: `${button.border}px`,
      borderStyle: "solid",
      fontWeight: "600",
    },
  };
};

const element = (kind: Kind, style: CSSProperties): HTMLElement => {
  const made = document.createElement(TAGS[kind]);
  Object.assign(made.style, style);
  return made;
};

/**
 * The most any of these characters takes in the font of the page, as a share
 * of the font size. Every kind of text is measured, as a title may be bold.
 * Each character is measured in a run of its own kind, long enough for the
 * space between two of them to count.
 */
function widestCharacter(
  stage: HTMLElement,
  scale: number,
  characters: ReadonlySet<string>,
): number {
  const RUN = 20;
  let widest = 0;
  for (const [kind, style] of Object.entries(stylesAt(scale))) {
    const text = element(kind as Kind, style);
    const runs = Array.from(characters, (character) => {
      const run = document.createElement("span");
      run.style.cssText = "display: inline-block; white-space: nowrap";
      run.textContent = character.repeat(RUN);
      return run;
    });
    text.append(...runs);
    stage.append(text);
    const size = Number.parseFloat(getComputedStyle(text).fontSize);
    for (const run of runs) {
      widest = Math.max(widest, run.getBoundingClientRect().width / RUN / size);
    }
    text.remove();
  }
  return widest;
}

/**
 * The least a character takes on average over any `MEASURE + 1` in a row of
 * `words`, drawn as body text, as a share of the font size. Shorter words fill
 * no such line and are measured whole.
 */
function narrowestLine(
  stage: HTMLElement,
  scale: number,
  words: string,
): number {
  const text = element("text", stylesAt(scale).text);
  text.textContent = words;
  text.style.position = "absolute";
  text.style.whiteSpace = "nowrap";
  stage.append(text);
  const size = Number.parseFloat(getComputedStyle(text).fontSize);
  const node = text.firstChild as Text;
  const range = document.createRange();
  const widths = Array.from({ length: node.length }, (_, index) => {
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    return range.getBoundingClientRect().width;
  });
  text.remove();
  const length = Math.min(MEASURE + 1, widths.length);
  let least = Number.POSITIVE_INFINITY;
  for (let from = 0; from + length <= widths.length; from += 1) {
    const line = widths.slice(from, from + length);
    const sum = line.reduce((total, width) => total + width, 0);
    least = Math.min(least, sum / length / size);
  }
  return least;
}

/** What the layout is given: the room, the text size and the font. */
interface Room {
  readonly width: number;
  readonly scale: number;
  readonly advance: number;
  readonly narrow: number;
}

const rangeOf = (name: string): readonly [number, number] =>
  SHEET_DOMAIN[name] as readonly [number, number];

function roomOf(
  stage: HTMLElement,
  body: string,
  characters: ReadonlySet<string>,
): Room {
  const scale =
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) /
    USUAL_TEXT;
  const [, mostNarrow] = rangeOf("narrow");
  return {
    width: stage.clientWidth,
    scale,
    advance: Math.max(
      rangeOf("advance")[0],
      widestCharacter(stage, scale, characters),
    ),
    narrow:
      body.length > 0
        ? Math.min(mostNarrow, narrowestLine(stage, scale, body))
        : mostNarrow,
  };
}

/**
 * The range the layout is made for, with this room in it. In a room that is out
 * of the range every text still gets the lines it needs, and the body a short
 * enough line; only the other rules are then not known to hold.
 */
const around = (room: Room) =>
  Object.fromEntries(
    Object.entries(room).map(([name, value]) => {
      const [least, most] = rangeOf(name);
      return [name, [Math.min(least, value), Math.max(most, value)] as const];
    }),
  );

const placed = ({ x, y, width, height }: Box): CSSProperties => ({
  position: "absolute",
  left: `${x}px`,
  top: `${y}px`,
  width: `${width}px`,
  height: `${height}px`,
});

/** Draws one request. Give it the request's id as its `key`. */
export function KernelStep(props: KernelStepProps) {
  const { requestId, interface: spec, shown } = props;
  const stage = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const root = useRef<CeremonyStepElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [room, setRoom] = useState<Room>();

  const characters = [
    ...new Set([
      ...PRINTABLE,
      ...[
        spec.title,
        spec.body,
        ...(spec.fields ?? []).map(({ label }) => label),
        ...spec.actions.map(({ label }) => label),
        ...Object.values(shown).map(({ text }) => text),
      ]
        .join("")
        .replaceAll(/\s/g, ""),
    ]),
  ].join("");
  useLayoutEffect(() => {
    const read = (): void => {
      const element = stage.current;
      // Nothing can be measured where nothing is drawn, as in a closed drawer.
      if (element === null || element.clientWidth === 0) return;
      const now = roomOf(element, spec.body, new Set(characters));
      setRoom((before) =>
        before !== undefined &&
        Object.entries(now).every(
          ([name, value]) => before[name as keyof Room] === value,
        )
          ? before
          : now,
      );
    };
    read();
    // The ruler is as wide as the stage and as high as the reader's text, and
    // what is drawn does not change it. It is drawn anew before it is painted.
    const observer = new ResizeObserver(() => flushSync(read));
    observer.observe(ruler.current as HTMLElement);
    document.fonts?.addEventListener("loadingdone", read);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", read);
    };
  }, [spec.body, characters]);

  const bounds = JSON.stringify(
    Object.entries(shown).map(([name, { text, longest }]) => [
      name,
      Math.max(1, longest, text.length),
    ]),
  );
  const layout = useMemo(
    () =>
      room === undefined
        ? undefined
        : sheetLayout(spec, {
            domain: around(room),
            longest: Object.fromEntries(
              JSON.parse(bounds) as [string, number][],
            ),
          }),
    [room, spec, bounds],
  );

  const drawn = room !== undefined;
  useEffect(() => {
    const step = root.current;
    if (!drawn || step === null) return;
    if (latest.current.takeFocus) title.current?.focus();
    const answered = (event: Event): void => {
      const { value } = (event as CustomEvent<{ value: StepAnswer }>).detail;
      const { activeElement } = document;
      const used = step.contains(activeElement)
        ? (activeElement as HTMLElement)
        : null;
      void latest.current.onAnswer(value).then((taken) => {
        if (taken || !step.isConnected) return;
        step.api.reopen();
        // A control that is off has lost the focus.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) {
            (step.querySelector("input") ?? used)?.focus();
          }
        });
      });
    };
    step.addEventListener("answer", answered);
    return () => step.removeEventListener("answer", answered);
  }, [drawn]);

  let step: ReactNode = null;
  let height = 0;
  if (room !== undefined && layout !== undefined) {
    const at = measure(layout, {
      ...room,
      ...Object.fromEntries(
        Object.entries(shown).map(([name, { text }]) => [
          `length:${name}`,
          text.length,
        ]),
      ),
    });
    height = at.height;
    const styles = stylesAt(room.scale);
    const { control } = SHEET_STYLE;
    const primary = spec.actions.find(({ emphasis }) => emphasis === "primary");
    const box = (name: string) => ({
      key: name,
      "data-box": name,
      style: placed(at.boxes[name] as Box),
    });
    const text = (name: string, kind: Kind) => {
      const { style, ...rest } = box(name);
      return { ...rest, style: { ...styles[kind], ...style } };
    };
    const { key, ...heading } = text("title", "title");
    const parts = new Map<string, ReactNode>([
      [
        "title",
        <h3 key={key} {...heading} ref={title} tabIndex={-1}>
          {spec.title}
        </h3>,
      ],
      ["body", createElement("p", text("body", "text"), spec.body)],
    ]);
    for (const [name, { text: words }] of Object.entries(shown)) {
      const at = `shows:${name}`;
      parts.set(at, createElement("p", text(at, "value"), words));
    }
    for (const { name, label, kind } of spec.fields ?? []) {
      parts.set(
        `field:${name}`,
        createElement(
          "ceremony-step-field",
          { ...box(`field:${name}`), name },
          <label style={styles.label}>
            {label}
            <input
              type={kind === "secret" ? "password" : "text"}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              style={{
                ...styles.text,
                display: "block",
                width: "100%",
                height: `${control.height * Math.max(1, room.scale)}px`,
                marginTop: `${control.gap}px`,
                padding: "0 12px",
                borderWidth: "1px",
                borderStyle: "solid",
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) {
                  return;
                }
                if (primary) root.current?.api.answer(primary.id);
              }}
            />
          </label>,
        ),
      );
    }
    for (const { id, label, emphasis } of spec.actions) {
      parts.set(
        `action:${id}`,
        createElement(
          "ceremony-step-action",
          { ...box(`action:${id}`), value: id },
          <button
            type="button"
            className={emphasis === "primary" ? "primary" : undefined}
            style={styles.button}
          >
            {label}
          </button>,
        ),
      );
    }
    step = createElement(
      "ceremony-step",
      { ref: root, "data-request": requestId },
      // Tab follows the document, so the document follows the layout's order.
      layout.order.map((name) => parts.get(name)),
    );
  }

  return (
    <div
      ref={stage}
      data-kernel-stage=""
      {...(room && {
        "data-advance": room.advance,
        "data-narrow": room.narrow,
        "data-scale": room.scale,
      })}
      style={{
        position: "relative",
        width: "100%",
        maxWidth: `${rangeOf("width")[1]}px`,
        height: `${height}px`,
        overflow: "hidden",
      }}
    >
      <div
        ref={ruler}
        aria-hidden="true"
        style={{
          position: "absolute",
          insetInline: 0,
          height: "1rem",
          visibility: "hidden",
        }}
      />
      {step}
    </div>
  );
}
