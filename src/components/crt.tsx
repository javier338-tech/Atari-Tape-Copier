import { useEffect, useRef } from "react";

const FONT_SRC = `
@ 
00000
00000
00000
00000
00000
00000
00000
@0
01110
10001
10011
10101
11001
10001
01110
@1
00100
01100
00100
00100
00100
00100
01110
@2
01110
10001
00001
00010
00100
01000
11111
@3
11110
00001
00001
01110
00001
00001
11110
@4
00010
00110
01010
10010
11111
00010
00010
@5
11111
10000
10000
11110
00001
00001
11110
@6
01110
10000
10000
11110
10001
10001
01110
@7
11111
00001
00010
00100
01000
01000
01000
@8
01110
10001
10001
01110
10001
10001
01110
@9
01110
10001
10001
01111
00001
00001
01110
@A
01110
10001
10001
11111
10001
10001
10001
@B
11110
10001
10001
11110
10001
10001
11110
@C
01110
10001
10000
10000
10000
10001
01110
@D
11100
10010
10001
10001
10001
10010
11100
@E
11111
10000
10000
11110
10000
10000
11111
@F
11111
10000
10000
11110
10000
10000
10000
@G
01110
10001
10000
10111
10001
10001
01111
@H
10001
10001
10001
11111
10001
10001
10001
@I
01110
00100
00100
00100
00100
00100
01110
@J
00111
00010
00010
00010
10010
10010
01100
@K
10001
10010
10100
11000
10100
10010
10001
@L
10000
10000
10000
10000
10000
10000
11111
@M
10001
11011
10101
10101
10001
10001
10001
@N
10001
11001
10101
10011
10001
10001
10001
@O
01110
10001
10001
10001
10001
10001
01110
@P
11110
10001
10001
11110
10000
10000
10000
@Q
01110
10001
10001
10001
10101
10010
01101
@R
11110
10001
10001
11110
10100
10010
10001
@S
01111
10000
10000
01110
00001
00001
11110
@T
11111
00100
00100
00100
00100
00100
00100
@U
10001
10001
10001
10001
10001
10001
01110
@V
10001
10001
10001
10001
10001
01010
00100
@W
10001
10001
10001
10101
10101
10101
01010
@X
10001
10001
01010
00100
01010
10001
10001
@Y
10001
10001
01010
00100
00100
00100
00100
@Z
11111
00001
00010
00100
01000
10000
11111
@.
00000
00000
00000
00000
00000
01100
01100
@,
00000
00000
00000
00000
00100
00100
01000
@!
00100
00100
00100
00100
00100
00000
00100
@?
01110
10001
00001
00010
00100
00000
00100
@-
00000
00000
00000
11111
00000
00000
00000
@/
00001
00010
00010
00100
01000
01000
10000
@:
00000
01100
01100
00000
01100
01100
00000
@(
00010
00100
01000
01000
01000
00100
00010
@)
01000
00100
00010
00010
00010
00100
01000
@+
00000
00100
00100
11111
00100
00100
00000
@*
00100
10101
01110
00100
01110
10101
00100
@'
00100
00100
01000
00000
00000
00000
00000
`;

const GLYPHS = new Map<string, number[]>();

for (const block of FONT_SRC.trim().split("@").slice(1)) {
  const lines = block.replace(/\n$/, "").split("\n");
  const ch = lines[0];
  const bits = lines.slice(1, 8).map((row) => {
    let n = 0;
    for (let i = 0; i < 5; i++) if (row[i] === "1") n |= 1 << (4 - i);
    return n;
  });
  GLYPHS.set(ch, bits);
}

function glyph(ch: string) {
  return GLYPHS.get(ch) ?? GLYPHS.get("?")!;
}

const COLS = 40;
const CELL = 8;

function paintRow(
  ctx: CanvasRenderingContext2D,
  text: string,
  y: number,
  ink: string,
  paper: string,
) {
  ctx.fillStyle = paper;
  ctx.fillRect(0, y, COLS * CELL, CELL);
  ctx.fillStyle = ink;
  const chars = text.padEnd(COLS, " ").slice(0, COLS).split("");
  chars.forEach((ch, i) => {
    const rows = glyph(ch);
    const x = i * CELL + 1;
    for (let r = 0; r < rows.length; r++) {
      const bits = rows[r];
      for (let c = 0; c < 5; c++) {
        if (bits & (1 << (4 - c))) ctx.fillRect(x + c, y + 1 + r, 1, 1);
      }
    }
  });
}

function center(text: string) {
  const body = text.slice(0, 16);
  const pad = Math.floor((COLS - body.length) / 2);
  return `${" ".repeat(pad)}${body}`;
}

export function CrtScreen({
  lines,
  blocks,
}: {
  lines: [string, string, string];
  blocks: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const caption = "BLOQUES ";
  const label = `${caption}${blocks}`;
  const footer = `${" ".repeat(Math.floor((COLS - label.length) / 2))}${label}`;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const css = getComputedStyle(document.documentElement);
    const ink = css.getPropertyValue("--color-orange-bright").trim() || "#ff8a3d";
    const paper = css.getPropertyValue("--color-orange-ink").trim() || "#2c160e";
    const crt = css.getPropertyValue("--color-crt").trim() || "#070604";
    const top = 10;
    const gap = 14;
    const height = top + CELL * 3 + gap + CELL + 10;
    canvas.width = COLS * CELL;
    canvas.height = height;
    ctx.fillStyle = crt;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    lines.forEach((line, i) => paintRow(ctx, center(line), top + i * CELL, ink, paper));
    paintRow(ctx, footer, top + CELL * 3 + gap, ink, paper);
  }, [lines, footer]);

  return (
    <div className="screen">
      <canvas ref={ref} role="img" aria-label={`Pantalla de carga. ${lines.filter(Boolean).join(". ")}. Bloques ${blocks}.`} />
      <div className="scan" />
    </div>
  );
}
