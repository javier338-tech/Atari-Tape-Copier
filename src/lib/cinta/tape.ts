// Atari 8-bit cassette copier.
// 800 baud is inside the OS detector window (about 447–895; a 410 is
// reliable up to ~820). Mark 5327 Hz, space 3995 Hz, 10-bit bytes
// (start space, 8 data LSB first, stop mark). Records are the SIO
// frame: $55 $55, control $FC, 128 data, end-around checksum.

export const BAUD = 800;
export const MARK_HZ = 5327;
export const SPACE_HZ = 3995;
export const SAMPLE_RATE = 44100;
export const LEADER_MS = 20000;
export const IRG_MS = 3000;
export const FRAME = 132;

export type Segment = { start: number; end: number; bytes: Uint8Array };

export type TapePlan = {
  image: Uint8Array;
  origin: number;
  entry: number;
  buffer: number;
  payload: Uint8Array;
  framed: Uint8Array[];
  irgMs: number[];
  payloadBlocks: number;
  bootBlocks: number;
  totalBlocks: number;
  seconds: number;
  segments: Segment[];
  digits: number;
  lineAddr: [number, number, number];
  ramNote: string | null;
};

const ACCENT: Record<string, string> = {
  á: "A", é: "E", í: "I", ó: "O", ú: "U", ü: "U", ñ: "N",
  Á: "A", É: "E", Í: "I", Ó: "O", Ú: "U", Ü: "U", Ñ: "N",
};

/** Orange loader lines: uppercase ATASCII, 16 characters. */
export function sanitizeLine(input: string): string {
  let out = "";
  for (const ch of input) {
    const up = (ACCENT[ch] ?? ch).toUpperCase();
    const code = up.charCodeAt(0);
    const ok =
      up === " " ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      ".,!?-/:()+*'".includes(up);
    if (!ok) continue;
    out += up;
    if (out.length >= 16) break;
  }
  return out;
}

export function parseXex(data: Uint8Array): Segment[] {
  if (data.length < 4) throw new Error("El archivo es demasiado corto para ser un XEX.");
  if (data.length > 0xffff) throw new Error("El XEX no cabe en un solo cargado de cinta.");
  let i = 0;
  const read = () => {
    if (i >= data.length) throw new Error("El XEX está truncado.");
    return data[i++];
  };
  const word = () => read() | (read() << 8);
  if (data[0] === 0xff && data[1] === 0xff) i = 2;
  const segs: Segment[] = [];
  while (i < data.length) {
    let start = word();
    if (start === 0xffff) {
      if (i >= data.length) break;
      start = word();
    }
    const end = word();
    if (end < start) throw new Error("Hay un segmento XEX con el fin antes del inicio.");
    const n = end - start + 1;
    const bytes = new Uint8Array(n);
    for (let k = 0; k < n; k++) bytes[k] = read();
    segs.push({ start, end, bytes });
  }
  if (!segs.length) throw new Error("El XEX no tiene segmentos.");
  return segs;
}

function overlaps(a0: number, a1: number, b0: number, b1: number) {
  return a0 <= b1 && b0 <= a1;
}

export function chooseHome(segs: Segment[], imageLen: number) {
  const size = Math.ceil(imageLen / 128) * 128;
  if (size > 1024) return null;
  const buffers = [0x0500, 0x0600, 0x0700, 0x0c00, 0x1000, 0x1400];
  for (let origin = 0x0800; origin <= 0xb000; origin += 0x0400) {
    const end = origin + size - 1;
    if ((origin & 0xfc00) !== (end & 0xfc00)) continue;
    if (segs.some((s) => overlaps(s.start, s.end, origin, end))) continue;
    for (const buffer of buffers) {
      if (overlaps(buffer, buffer + 127, origin, end)) continue;
      if (segs.some((s) => overlaps(s.start, s.end, buffer, buffer + 127))) continue;
      return {
        origin,
        buffer,
        ramNote: end >= 0x4000 ? "Esta cinta usa RAM alta: hace falta un Atari de 48 KB." : null,
      };
    }
  }
  return null;
}

type Kind = "abs" | "rel" | "lo" | "hi";

class A2 {
  bytes: number[] = [];
  labels = new Map<string, number>();
  fixups: { pos: number; name: string; kind: Kind }[] = [];
  origin: number;
  constructor(origin: number) {
    this.origin = origin;
  }
  label(name: string) {
    if (this.labels.has(name)) throw new Error(`Etiqueta repetida ${name}`);
    this.labels.set(name, this.origin + this.bytes.length);
  }
  db(...xs: number[]) {
    for (const x of xs) this.bytes.push(x & 255);
  }
  imm(op: number, v: number) {
    this.db(op, v);
  }
  immLab(op: number, name: string, part: "lo" | "hi") {
    this.db(op);
    this.fixups.push({ pos: this.bytes.length, name, kind: part });
    this.db(0);
  }
  abs(op: number, name: string) {
    this.db(op);
    this.fixups.push({ pos: this.bytes.length, name, kind: "abs" });
    this.db(0, 0);
  }
  absN(op: number, addr: number) {
    this.db(op, addr & 255, (addr >> 8) & 255);
  }
  rel(op: number, name: string) {
    this.db(op);
    this.fixups.push({ pos: this.bytes.length, name, kind: "rel" });
    this.db(0);
  }
  word(name: string) {
    this.fixups.push({ pos: this.bytes.length, name, kind: "abs" });
    this.db(0, 0);
  }
  finish() {
    for (const f of this.fixups) {
      const addr = this.labels.get(f.name);
      if (addr === undefined) throw new Error(`Falta ${f.name}`);
      if (f.kind === "abs") {
        this.bytes[f.pos] = addr & 255;
        this.bytes[f.pos + 1] = (addr >> 8) & 255;
      } else if (f.kind === "rel") {
        const rel = addr - (this.origin + f.pos + 1);
        if (rel < -128 || rel > 127) throw new Error(`Salto largo a ${f.name} (${rel})`);
        this.bytes[f.pos] = rel & 255;
      } else if (f.kind === "lo") this.bytes[f.pos] = addr & 255;
      else this.bytes[f.pos] = (addr >> 8) & 255;
    }
    return { code: Uint8Array.from(this.bytes), labels: this.labels };
  }
}

const LDA_I = 0xa9, LDX_I = 0xa2, STA = 0x8d, LDA = 0xad, LDAX = 0xbd, STAX = 0x9d;
const STX = 0x8e, LDX = 0xae, INC = 0xee, DEC = 0xce, CMP = 0xc9, CPX = 0xe0;
const AND = 0x2d, ORA = 0x0d, ORAI = 0x09, ADC = 0x69, SBC = 0xe9, SBC_A = 0xed;
const JSR = 0x20, JMP = 0x4c, RTS = 0x60, STY = 0x8c;
const CLC = 0x18, SEC = 0x38, BCC = 0x90, BCS = 0xb0, BEQ = 0xf0, BNE = 0xd0, BPL = 0x10;
const INX = 0xe8, TXA = 0x8a, TAY = 0xa8, TYA = 0x98;

function textRow(message: string): number[] {
  const text = sanitizeLine(message);
  const row = Array(40).fill(0x20);
  const col = Math.floor((40 - text.length) / 2);
  for (let i = 0; i < text.length; i++) row[col + i] = text.charCodeAt(i);
  return row;
}

function link(opts: {
  origin: number;
  buffer: number;
  left: number;
  blocks: number;
  messages: [string, string, string];
}) {
  const a = new A2(opts.origin);
  const lda = (v: number) => a.imm(LDA_I, v);
  const ldx = (v: number) => a.imm(LDX_I, v);
  const sta = (n: string) => a.abs(STA, n);
  const stan = (addr: number) => a.absN(STA, addr);
  const ldan = (addr: number) => a.absN(LDA, addr);
  const ldav = (n: string) => a.abs(LDA, n);

  // Cassette boot header. Byte 1 is the record count (patched). Bytes 2-3
  // are the load address. Bytes 4-5 are the init vector. The OS enters at +6.
  a.label("origin");
  a.db(0x00, 0x00);
  a.word("origin");
  a.word("entry");

  a.label("entry");
  lda(0x01);
  stan(0x03f8);
  ldan(0xd301);
  a.imm(ORAI, 0x02);
  stan(0xd301);
  lda(0x00);
  stan(0x004d);

  lda(0x20);
  stan(0x02c6);
  stan(0xd018);
  lda(0x0e);
  stan(0x02c5);
  stan(0xd017);
  lda(0x00);
  stan(0x02c8);
  stan(0xd01a);
  stan(0x02c4);
  stan(0xd016);
  lda(0xe0);
  stan(0x02f4);
  stan(0xd409);

  a.immLab(LDA_I, "dlist", "lo");
  stan(0x0230);
  a.immLab(LDA_I, "dlist", "hi");
  stan(0x0231);
  lda(0x22);
  stan(0x022f);
  stan(0xd400);
  a.abs(JSR, "show");
  lda(128);
  sta("idx");
  lda(0);
  sta("state");
  sta("seen_first");
  sta("seen_run");
  a.abs(JMP, "parse");

  a.label("show");
  lda(0);
  stan(0x004d);
  ldav("blocks_lo");
  sta("tmp_lo");
  ldav("blocks_hi");
  sta("tmp_hi");
  ldx(0);
  a.label("hund");
  ldav("tmp_lo");
  a.db(SEC);
  a.imm(SBC, 100);
  a.db(TAY);
  ldav("tmp_hi");
  a.imm(SBC, 0);
  a.rel(BCC, "hund_done");
  sta("tmp_hi");
  a.abs(STY, "tmp_lo");
  a.db(INX);
  a.abs(JMP, "hund");
  a.label("hund_done");
  a.db(TXA);
  a.db(CLC);
  a.imm(ADC, 0x30);
  sta("digits");
  ldx(0);
  a.label("tens");
  ldav("tmp_lo");
  a.db(SEC);
  a.imm(SBC, 10);
  a.rel(BCC, "ones");
  sta("tmp_lo");
  a.db(INX);
  a.abs(JMP, "tens");
  a.label("ones");
  a.db(TXA);
  a.db(CLC);
  a.imm(ADC, 0x30);
  sta("d1");
  ldav("tmp_lo");
  a.db(CLC);
  a.imm(ADC, 0x30);
  sta("d2");
  a.db(RTS);

  a.label("read_block");
  lda(0x60);
  stan(0x0300);
  lda(0x01);
  stan(0x0301);
  lda(0x52);
  stan(0x0302);
  lda(0x40);
  stan(0x0303);
  a.immLab(LDA_I, "BUF", "lo");
  stan(0x0304);
  a.immLab(LDA_I, "BUF", "hi");
  stan(0x0305);
  lda(0x20);
  stan(0x0306);
  lda(0x00);
  stan(0x0307);
  lda(0x80);
  stan(0x0308);
  lda(0x00);
  stan(0x0309);
  stan(0x030a);
  stan(0x030b);
  a.absN(JSR, 0xe459);
  a.rel(BPL, "sio_ok");
  a.abs(JMP, "bad");
  a.label("sio_ok");
  lda(0);
  sta("idx");
  ldav("blocks_lo");
  a.rel(BNE, "dec_lo");
  a.abs(DEC, "blocks_hi");
  a.label("dec_lo");
  a.abs(DEC, "blocks_lo");
  a.abs(JSR, "show");
  a.db(RTS);

  a.label("get_byte");
  ldav("left_lo");
  a.abs(ORA, "left_hi");
  a.rel(BEQ, "gb_eof");
  ldav("left_lo");
  a.rel(BNE, "gb_dlo");
  a.abs(DEC, "left_hi");
  a.label("gb_dlo");
  a.abs(DEC, "left_lo");
  a.abs(LDX, "idx");
  a.imm(CPX, 128);
  a.rel(BCC, "gb_have");
  a.abs(JSR, "read_block");
  ldx(0);
  a.label("gb_have");
  a.abs(LDAX, "BUF");
  a.db(INX);
  a.abs(STX, "idx");
  a.db(CLC);
  a.db(RTS);
  a.label("gb_eof");
  a.db(SEC);
  a.db(RTS);

  a.label("parse");
  a.abs(JSR, "get_byte");
  a.rel(BCC, "parse_byte");
  a.abs(JMP, "endfile");
  a.label("parse_byte");
  a.abs(LDX, "state");
  a.rel(BEQ, "st0");
  a.imm(CPX, 1);
  a.rel(BEQ, "st1");
  a.imm(CPX, 2);
  a.rel(BEQ, "st2");
  a.imm(CPX, 3);
  a.rel(BEQ, "st3");
  a.abs(JMP, "st4");

  a.label("st0");
  sta("start_lo");
  lda(1);
  sta("state");
  a.abs(JMP, "parse");

  a.label("st1");
  sta("start_hi");
  ldav("start_lo");
  a.abs(AND, "start_hi");
  a.imm(CMP, 0xff);
  a.rel(BNE, "st1_go");
  lda(0);
  sta("state");
  a.abs(JMP, "parse");
  a.label("st1_go");
  lda(2);
  sta("state");
  a.abs(JMP, "parse");

  a.label("st2");
  sta("end_lo");
  lda(3);
  sta("state");
  a.abs(JMP, "parse");

  a.label("st3");
  sta("end_hi");
  ldav("end_lo");
  a.db(SEC);
  a.abs(SBC_A, "start_lo");
  sta("rem_lo");
  ldav("end_hi");
  a.abs(SBC_A, "start_hi");
  a.rel(BCS, "range_ok");
  a.abs(JMP, "bad");
  a.label("range_ok");
  sta("rem_hi");
  a.abs(INC, "rem_lo");
  a.rel(BNE, "rem_nc");
  a.abs(INC, "rem_hi");
  a.label("rem_nc");
  ldav("start_lo");
  sta("smc");
  ldav("start_hi");
  sta("smc_hi");
  ldav("seen_first");
  a.rel(BNE, "no_first");
  ldav("start_hi");
  a.imm(CMP, 0x02);
  a.rel(BNE, "save_first");
  ldav("start_lo");
  a.imm(CMP, 0xe0);
  a.rel(BEQ, "no_first");
  a.imm(CMP, 0xe2);
  a.rel(BEQ, "no_first");
  a.label("save_first");
  ldav("start_lo");
  sta("first_lo");
  ldav("start_hi");
  sta("first_hi");
  lda(1);
  sta("seen_first");
  a.label("no_first");
  lda(4);
  sta("state");
  a.abs(JMP, "parse");

  // STA absolute, operand patched as the XEX store pointer.
  a.label("st4");
  a.db(0x8d);
  a.label("smc");
  a.db(0x00);
  a.label("smc_hi");
  a.db(0x00);
  a.abs(INC, "smc");
  a.rel(BNE, "st4_nc");
  a.abs(INC, "smc_hi");
  a.label("st4_nc");
  ldav("rem_lo");
  a.rel(BNE, "st4_dlo");
  a.abs(DEC, "rem_hi");
  a.label("st4_dlo");
  a.abs(DEC, "rem_lo");
  ldav("rem_lo");
  a.abs(ORA, "rem_hi");
  a.rel(BEQ, "seg_done");
  a.abs(JMP, "parse");

  a.label("seg_done");
  ldav("start_lo");
  a.imm(CMP, 0xe2);
  a.rel(BNE, "not_init");
  ldav("start_hi");
  a.imm(CMP, 0x02);
  a.rel(BNE, "not_init");
  ldav("end_lo");
  a.imm(CMP, 0xe3);
  a.rel(BNE, "not_init");
  ldav("end_hi");
  a.imm(CMP, 0x02);
  a.rel(BNE, "not_init");
  a.abs(JSR, "do_init");
  a.label("not_init");
  ldav("start_lo");
  a.imm(CMP, 0xe0);
  a.rel(BNE, "not_run");
  ldav("start_hi");
  a.imm(CMP, 0x02);
  a.rel(BNE, "not_run");
  ldav("end_lo");
  a.imm(CMP, 0xe1);
  a.rel(BNE, "not_run");
  ldav("end_hi");
  a.imm(CMP, 0x02);
  a.rel(BNE, "not_run");
  lda(1);
  sta("seen_run");
  a.label("not_run");
  lda(0);
  sta("state");
  a.abs(JMP, "parse");

  a.label("do_init");
  a.db(0x6c, 0xe2, 0x02);

  a.label("endfile");
  ldav("state");
  a.rel(BEQ, "clean");
  a.abs(JMP, "bad");
  a.label("clean");
  lda(0x3c);
  stan(0xd302);
  ldav("seen_run");
  a.rel(BNE, "go_run");
  ldav("seen_first");
  a.rel(BNE, "plant_run");
  a.abs(JMP, "bad");
  a.label("plant_run");
  ldav("first_lo");
  stan(0x02e0);
  ldav("first_hi");
  stan(0x02e1);
  a.label("go_run");
  ldan(0x02e0);
  stan(0x000a);
  ldan(0x02e1);
  stan(0x000b);
  a.db(0x6c, 0xe0, 0x02);

  a.label("bad");
  ldx(0);
  a.label("err_lp");
  a.abs(LDAX, "errtxt");
  a.rel(BEQ, "err_hang");
  a.abs(STAX, "footer");
  a.db(INX);
  a.abs(JMP, "err_lp");
  a.label("err_hang");
  a.abs(JMP, "err_hang");

  a.label("errtxt");
  a.db(0x45, 0x52, 0x52, 0x4f, 0x52, 0x00);

  a.label("idx");
  a.db(0);
  a.label("state");
  a.db(0);
  a.label("seen_first");
  a.db(0);
  a.label("seen_run");
  a.db(0);
  a.label("left_lo");
  a.db(opts.left & 255);
  a.label("left_hi");
  a.db((opts.left >> 8) & 255);
  a.label("blocks_lo");
  a.db(opts.blocks & 255);
  a.label("blocks_hi");
  a.db((opts.blocks >> 8) & 255);
  a.label("tmp_lo");
  a.db(0);
  a.label("tmp_hi");
  a.db(0);
  a.label("start_lo");
  a.db(0);
  a.label("start_hi");
  a.db(0);
  a.label("end_lo");
  a.db(0);
  a.label("end_hi");
  a.db(0);
  a.label("rem_lo");
  a.db(0);
  a.label("rem_hi");
  a.db(0);
  a.label("first_lo");
  a.db(0);
  a.label("first_hi");
  a.db(0);

  a.label("dlist");
  a.db(0x70, 0x70, 0x70, 0x70, 0x70, 0x70);
  a.db(0x42);
  a.word("line1");
  a.db(0x02, 0x02);
  a.db(0x70, 0x70, 0x70, 0x70, 0x70, 0x70);
  a.db(0x42);
  a.word("footer");
  a.db(0x41);
  a.word("dlist");

  a.label("line1");
  a.db(...textRow(opts.messages[0]));
  a.label("line2");
  a.db(...textRow(opts.messages[1]));
  a.label("line3");
  a.db(...textRow(opts.messages[2]));

  const foot = Array(40).fill(0x20);
  const caption = "BLOQUES ";
  const col = Math.floor((40 - (caption.length + 3)) / 2);
  for (let i = 0; i < caption.length; i++) foot[col + i] = caption.charCodeAt(i);
  const digitAt = col + caption.length;
  foot[digitAt] = 0x30;
  foot[digitAt + 1] = 0x30;
  foot[digitAt + 2] = 0x30;
  a.label("footer");
  a.db(...foot.slice(0, digitAt));
  a.label("digits");
  a.db(foot[digitAt]);
  a.label("d1");
  a.db(foot[digitAt + 1]);
  a.label("d2");
  a.db(foot[digitAt + 2]);
  a.db(...foot.slice(digitAt + 3));

  a.labels.set("BUF", opts.buffer);
  const { code, labels } = a.finish();
  const entry = labels.get("entry");
  if (entry !== opts.origin + 6) throw new Error("La entrada del cargador no quedó en +6.");
  const nrec = Math.ceil(code.length / 128);
  if (nrec < 1 || nrec > 8) throw new Error("El cargador salió de tamaño.");
  const image = new Uint8Array(nrec * 128);
  image.set(code);
  image[1] = nrec;
  const lineAddr: [number, number, number] = [
    labels.get("line1")!,
    labels.get("line2")!,
    labels.get("line3")!,
  ];
  return { image, digits: labels.get("digits")!, lineAddr, entry, labels };
}

export function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (const b of bytes) {
    sum += b;
    if (sum >= 0x100) sum = (sum & 0xff) + 1;
  }
  return sum & 0xff;
}

export function frameRecord(data: Uint8Array): Uint8Array {
  if (data.length !== 128) throw new Error("Un registro de cinta lleva 128 bytes.");
  const rec = new Uint8Array(132);
  rec[0] = 0x55;
  rec[1] = 0x55;
  rec[2] = 0xfc;
  rec.set(data, 3);
  rec[131] = checksum(rec.subarray(2, 131));
  return rec;
}

export function splitPayload(payload: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < payload.length; i += 128) {
    const rec = new Uint8Array(128);
    rec.set(payload.subarray(i, Math.min(payload.length, i + 128)));
    out.push(rec);
  }
  return out;
}

export function tapeSeconds(records: number): number {
  const bitTime = (FRAME * 10) / BAUD;
  return LEADER_MS / 1000 + records * bitTime + Math.max(0, records - 1) * (IRG_MS / 1000) + 1;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
}

function sliceRecords(image: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < image.length; i += 128) out.push(image.subarray(i, i + 128));
  return out;
}

export function buildPlan(payload: Uint8Array, messages: [string, string, string]): TapePlan {
  const segments = parseXex(payload);
  const blocks = splitPayload(payload);
  const probe = link({
    origin: 0x0800,
    buffer: 0x0500,
    left: payload.length,
    blocks: blocks.length,
    messages,
  });
  const home = chooseHome(segments, probe.image.length);
  if (!home) {
    throw new Error("No hay hueco de RAM para el cargador sin pisar el programa.");
  }
  const linked = link({
    origin: home.origin,
    buffer: home.buffer,
    left: payload.length,
    blocks: blocks.length,
    messages,
  });
  const boot = sliceRecords(linked.image);
  const framed = [...boot.map((r) => frameRecord(r)), ...blocks.map((r) => frameRecord(r))];
  const irgMs = framed.map((_, i) => (i === 0 ? LEADER_MS : IRG_MS));
  return {
    image: linked.image,
    origin: home.origin,
    entry: linked.entry,
    buffer: home.buffer,
    payload,
    framed,
    irgMs,
    payloadBlocks: blocks.length,
    bootBlocks: boot.length,
    totalBlocks: framed.length,
    seconds: tapeSeconds(framed.length),
    segments,
    digits: linked.digits,
    lineAddr: linked.lineAddr,
    ramNote: home.ramNote,
  };
}

export function buildCas(plan: TapePlan): Uint8Array {
  const parts: Uint8Array[] = [];
  parts.push(chunk("FUJI", 0, new TextEncoder().encode("Cinta 800")));
  parts.push(chunk("baud", BAUD, new Uint8Array()));
  plan.framed.forEach((rec, i) => parts.push(chunk("data", plan.irgMs[i], rec)));
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function chunk(type: string, aux: number, data: Uint8Array): Uint8Array {
  if (type.length !== 4) throw new Error("Tipo de chunk CAS inválido.");
  const out = new Uint8Array(8 + data.length);
  for (let i = 0; i < 4; i++) out[i] = type.charCodeAt(i);
  out[4] = data.length & 255;
  out[5] = (data.length >> 8) & 255;
  out[6] = aux & 255;
  out[7] = (aux >> 8) & 255;
  out.set(data, 8);
  return out;
}

class Pcm {
  parts: Uint8Array[] = [];
  phase = 0;
  bitCursor = 0;
  tone(freq: number, n: number) {
    if (n <= 0) return;
    const out = new Uint8Array(n);
    const step = (2 * Math.PI * freq) / SAMPLE_RATE;
    for (let i = 0; i < n; i++) {
      out[i] = 128 + Math.round(Math.sin(this.phase) * 110);
      this.phase += step;
      if (this.phase > Math.PI * 2) this.phase -= Math.PI * 2;
    }
    this.parts.push(out);
  }
  ms(freq: number, ms: number) {
    this.tone(freq, Math.round((ms * SAMPLE_RATE) / 1000));
  }
  bit(one: boolean) {
    const next = this.bitCursor + SAMPLE_RATE / BAUD;
    const n = Math.round(next) - Math.round(this.bitCursor);
    this.bitCursor = next;
    this.tone(one ? MARK_HZ : SPACE_HZ, Math.max(1, n));
  }
  byte(value: number) {
    this.bit(false);
    for (let i = 0; i < 8; i++) this.bit(((value >> i) & 1) === 1);
    this.bit(true);
  }
  record(bytes: Uint8Array) {
    for (const b of bytes) this.byte(b);
  }
  concat() {
    let n = 0;
    for (const p of this.parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

export function wavHeader(dataLen: number): Uint8Array {
  const h = new DataView(new ArrayBuffer(44));
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i));
  };
  w(0, "RIFF");
  h.setUint32(4, 36 + dataLen, true);
  w(8, "WAVE");
  w(12, "fmt ");
  h.setUint32(16, 16, true);
  h.setUint16(20, 1, true);
  h.setUint16(22, 1, true);
  h.setUint32(24, SAMPLE_RATE, true);
  h.setUint32(28, SAMPLE_RATE, true);
  h.setUint16(32, 1, true);
  h.setUint16(34, 8, true);
  w(36, "data");
  h.setUint32(40, dataLen, true);
  return new Uint8Array(h.buffer);
}

/** Synchronous WAV, used to verify the tones. Includes the 20 s leader. */
export function encodeWav(framed: Uint8Array[]): Uint8Array {
  const pcm = new Pcm();
  pcm.ms(MARK_HZ, LEADER_MS);
  framed.forEach((rec, i) => {
    if (i > 0) pcm.ms(MARK_HZ, IRG_MS);
    pcm.record(rec);
  });
  pcm.ms(MARK_HZ, 1000);
  const data = pcm.concat();
  const out = new Uint8Array(44 + data.length);
  out.set(wavHeader(data.length), 0);
  out.set(data, 44);
  return out;
}

export async function renderWav(
  framed: Uint8Array[],
  onRecord: (done: number) => void,
): Promise<Uint8Array> {
  await new Promise((resolve) => setTimeout(resolve, 30));
  const pcm = new Pcm();
  pcm.ms(MARK_HZ, LEADER_MS);
  const gap = Math.min(70, Math.max(12, Math.round(1800 / Math.max(1, framed.length))));
  for (let i = 0; i < framed.length; i++) {
    if (i > 0) pcm.ms(MARK_HZ, IRG_MS);
    pcm.record(framed[i]);
    onRecord(i + 1);
    await new Promise((resolve) => setTimeout(resolve, gap));
  }
  pcm.ms(MARK_HZ, 1000);
  const data = pcm.concat();
  const out = new Uint8Array(44 + data.length);
  out.set(wavHeader(data.length), 0);
  out.set(data, 44);
  return out;
}

export function demoXex(): Uint8Array {
  // Border cycles with the frame counter, then loops. Run vector $4000.
  const code = [0xa5, 0x14, 0x8d, 0x1a, 0xd0, 0x4c, 0x00, 0x40];
  return Uint8Array.from([0xff, 0xff, 0x00, 0x40, 0x07, 0x40, ...code, 0xe0, 0x02, 0xe1, 0x02, 0x00, 0x40]);
}

export function runAddress(segments: Segment[]): number | null {
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i];
    if (s.start === 0x02e0 && s.end === 0x02e1 && s.bytes.length === 2) {
      return s.bytes[0] | (s.bytes[1] << 8);
    }
  }
  const first = segments.find((s) => !(s.start === 0x02e0 || s.start === 0x02e2));
  if (!first) return null;
  return first.start;
}
