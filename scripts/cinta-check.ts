import assert from "node:assert/strict";
import {
  BAUD,
  LEADER_MS,
  MARK_HZ,
  SAMPLE_RATE,
  buildCas,
  buildPlan,
  checksum,
  frameRecord,
  sanitizeLine,
  type TapePlan,
} from "../src/lib/cinta/tape.ts";

function u16(n: number) {
  return [n & 255, (n >> 8) & 255];
}

function segment(start: number, bytes: number[]) {
  const end = start + bytes.length - 1;
  return [...u16(start), ...u16(end), ...bytes];
}

function crossings(samples: Uint8Array, from: number, to: number) {
  let n = 0;
  for (let i = from + 1; i < to; i++) {
    const a = samples[i - 1] < 128;
    const b = samples[i] < 128;
    if (a !== b) n++;
  }
  return n;
}

type Cpu = {
  mem: Uint8Array;
  a: number;
  x: number;
  y: number;
  sp: number;
  pc: number;
  c: boolean;
  z: boolean;
  n: boolean;
  queue: Uint8Array[];
  reads: number;
};

function setZN(cpu: Cpu, v: number) {
  cpu.z = (v & 255) === 0;
  cpu.n = (v & 128) !== 0;
}

function push(cpu: Cpu, v: number) {
  cpu.mem[0x100 + cpu.sp] = v & 255;
  cpu.sp = (cpu.sp - 1) & 255;
}

function pull(cpu: Cpu) {
  cpu.sp = (cpu.sp + 1) & 255;
  return cpu.mem[0x100 + cpu.sp];
}

function rd(cpu: Cpu) {
  const v = cpu.mem[cpu.pc];
  cpu.pc = (cpu.pc + 1) & 0xffff;
  return v;
}

function word(cpu: Cpu) {
  const lo = rd(cpu);
  return lo | (rd(cpu) << 8);
}

function sio(cpu: Cpu) {
  const buf = cpu.mem[0x304] | (cpu.mem[0x305] << 8);
  const rec = cpu.queue.shift();
  if (!rec) {
    cpu.n = true;
    return;
  }
  for (let i = 0; i < 128; i++) cpu.mem[(buf + i) & 0xffff] = rec[i];
  cpu.reads++;
  cpu.n = false;
  cpu.z = false;
  cpu.c = false;
}

function runLoader(plan: TapePlan) {
  const cpu: Cpu = {
    mem: new Uint8Array(65536),
    a: 0,
    x: 0,
    y: 0,
    sp: 0xff,
    pc: plan.entry,
    c: false,
    z: false,
    n: false,
    queue: plan.framed.slice(plan.bootBlocks).map((frame) => frame.subarray(3, 131)),
    reads: 0,
  };
  cpu.mem.set(plan.image, plan.origin);
  const trace: number[] = [];
  for (let steps = 0; steps < 500000; steps++) {
    trace.push(cpu.pc);
    if (trace.length > 24) trace.shift();
    if (cpu.pc === 0xe459) {
      sio(cpu);
      const lo = pull(cpu);
      const hi = pull(cpu);
      cpu.pc = ((hi << 8) | lo) + 1;
      continue;
    }
    const op = rd(cpu);
    if (op === 0x6c) {
      const ptr = word(cpu);
      const dest = cpu.mem[ptr] | (cpu.mem[(ptr + 1) & 0xffff] << 8);
      if (ptr === 0x02e0) return { cpu, dest, trace };
      cpu.pc = dest & 0xffff;
      continue;
    }
    const abs = () => word(cpu);
    const absx = () => (abs() + cpu.x) & 0xffff;
    switch (op) {
      case 0xa9: cpu.a = rd(cpu); setZN(cpu, cpu.a); break;
      case 0xa2: cpu.x = rd(cpu); setZN(cpu, cpu.x); break;
      case 0xad: cpu.a = cpu.mem[abs()]; setZN(cpu, cpu.a); break;
      case 0xbd: cpu.a = cpu.mem[absx()]; setZN(cpu, cpu.a); break;
      case 0x8d: cpu.mem[abs()] = cpu.a; break;
      case 0x9d: cpu.mem[absx()] = cpu.a; break;
      case 0x8e: cpu.mem[abs()] = cpu.x; break;
      case 0xae: cpu.x = cpu.mem[abs()]; setZN(cpu, cpu.x); break;
      case 0x8c: cpu.mem[abs()] = cpu.y; break;
      case 0xee: {
        const p = abs();
        cpu.mem[p] = (cpu.mem[p] + 1) & 255;
        setZN(cpu, cpu.mem[p]);
        break;
      }
      case 0xce: {
        const p = abs();
        cpu.mem[p] = (cpu.mem[p] - 1) & 255;
        setZN(cpu, cpu.mem[p]);
        break;
      }
      case 0xc9: {
        const m = rd(cpu);
        cpu.c = cpu.a >= m;
        setZN(cpu, (cpu.a - m) & 255);
        break;
      }
      case 0xe0: {
        const m = rd(cpu);
        cpu.c = cpu.x >= m;
        setZN(cpu, (cpu.x - m) & 255);
        break;
      }
      case 0x2d: cpu.a &= cpu.mem[abs()]; setZN(cpu, cpu.a); break;
      case 0x0d: cpu.a |= cpu.mem[abs()]; setZN(cpu, cpu.a); break;
      case 0x09: cpu.a |= rd(cpu); setZN(cpu, cpu.a); break;
      case 0x69: {
        const r = cpu.a + rd(cpu) + (cpu.c ? 1 : 0);
        cpu.c = r > 255;
        cpu.a = r & 255;
        setZN(cpu, cpu.a);
        break;
      }
      case 0xe9: {
        const m = rd(cpu);
        const r = cpu.a - m - (cpu.c ? 0 : 1);
        cpu.c = r >= 0;
        cpu.a = r & 255;
        setZN(cpu, cpu.a);
        break;
      }
      case 0xed: {
        const m = cpu.mem[abs()];
        const r = cpu.a - m - (cpu.c ? 0 : 1);
        cpu.c = r >= 0;
        cpu.a = r & 255;
        setZN(cpu, cpu.a);
        break;
      }
      case 0x20: {
        const target = abs();
        const ret = (cpu.pc - 1) & 0xffff;
        push(cpu, ret >> 8);
        push(cpu, ret & 255);
        cpu.pc = target;
        break;
      }
      case 0x4c:
        cpu.pc = abs();
        if (cpu.mem[cpu.pc] === 0x4c && (cpu.mem[cpu.pc + 1] | (cpu.mem[cpu.pc + 2] << 8)) === cpu.pc) {
          throw new Error(`cuelgue en $${cpu.pc.toString(16)} traza ${trace.map((n) => n.toString(16)).join(" ")}`);
        }
        break;
      case 0x60: {
        const lo = pull(cpu);
        const hi = pull(cpu);
        cpu.pc = ((hi << 8) | lo) + 1;
        break;
      }
      case 0x18: cpu.c = false; break;
      case 0x38: cpu.c = true; break;
      case 0x90:
      case 0xb0:
      case 0xf0:
      case 0xd0:
      case 0x10:
      case 0x30: {
        const rel = rd(cpu);
        const off = rel < 128 ? rel : rel - 256;
        const take =
          (op === 0x90 && !cpu.c) ||
          (op === 0xb0 && cpu.c) ||
          (op === 0xf0 && cpu.z) ||
          (op === 0xd0 && !cpu.z) ||
          (op === 0x10 && !cpu.n) ||
          (op === 0x30 && cpu.n);
        if (take) cpu.pc = (cpu.pc + off) & 0xffff;
        break;
      }
      case 0xe8: cpu.x = (cpu.x + 1) & 255; setZN(cpu, cpu.x); break;
      case 0xaa: cpu.x = cpu.a; setZN(cpu, cpu.x); break;
      case 0x8a: cpu.a = cpu.x; setZN(cpu, cpu.a); break;
      case 0xa8: cpu.y = cpu.a; setZN(cpu, cpu.y); break;
      case 0x98: cpu.a = cpu.y; setZN(cpu, cpu.a); break;
      default:
        throw new Error(
          `opcode $${op.toString(16)} en $${(cpu.pc - 1).toString(16)} traza ${trace.map((n) => n.toString(16)).join(" ")}`,
        );
    }
  }
  throw new Error(`sin arranque. traza ${trace.map((n) => n.toString(16)).join(" ")}`);
}

function textAt(mem: Uint8Array, addr: number) {
  let s = "";
  for (let i = 0; i < 40; i++) s += String.fromCharCode(mem[addr + i]);
  return s;
}

const messages = ["HOLA ATARI", "CINTA 800", "BAUDIOS"] as [string, string, string];

{
  const init = [0xa9, 0x11, 0x8d, 0x00, 0x70, 0x60];
  const run = [0xa9, 0x22, 0x8d, 0x01, 0x70, 0x4c, 0x00, 0x41];
  const xex = Uint8Array.from([
    0xff, 0xff,
    ...segment(0x4000, init),
    0xe2, 0x02, 0xe3, 0x02, 0x00, 0x40,
    ...segment(0x4100, run),
    0xe0, 0x02, 0xe1, 0x02, 0x00, 0x41,
  ]);
  const plan = buildPlan(xex, messages);
  assert.equal(plan.image[0], 0);
  assert.equal(plan.image[1], plan.bootBlocks);
  assert.equal(plan.image[2] | (plan.image[3] << 8), plan.origin);
  assert.equal(plan.image[4] | (plan.image[5] << 8), plan.entry);
  assert.equal(plan.entry, plan.origin + 6);
  assert.equal(plan.payloadBlocks, 1);
  const { cpu, dest } = runLoader(plan);
  assert.equal(dest, 0x4100);
  assert.equal(cpu.mem[0x7000], 0x11);
  assert.equal(cpu.mem[0x4000], 0xa9);
  assert.equal(cpu.mem[0x4100], 0xa9);
  assert.equal(cpu.reads, 1);
  assert.equal(String.fromCharCode(cpu.mem[plan.digits], cpu.mem[plan.digits + 1], cpu.mem[plan.digits + 2]), "000");
  assert.ok(textAt(cpu.mem, plan.lineAddr[0]).includes("HOLA ATARI"));
  assert.ok(textAt(cpu.mem, plan.lineAddr[1]).includes("CINTA 800"));
  assert.ok(textAt(cpu.mem, plan.lineAddr[2]).includes("BAUDIOS"));
  assert.ok(textAt(cpu.mem, plan.digits - 8).includes("BLOQUES"));
}

{
  const bytes = Array.from({ length: 300 }, (_, i) => (i * 7) & 255);
  const xex = Uint8Array.from([0xff, 0xff, ...segment(0x2000, bytes), 0xe0, 0x02, 0xe1, 0x02, 0x00, 0x20]);
  const plan = buildPlan(xex, ["LINEA UNO", "DOS", "TRES Y MAS"]);
  assert.equal(plan.payloadBlocks, 3);
  const { cpu, dest } = runLoader(plan);
  assert.equal(dest, 0x2000);
  assert.equal(cpu.reads, 3);
  for (let i = 0; i < 300; i++) assert.equal(cpu.mem[0x2000 + i], bytes[i]);
  assert.equal(cpu.mem[0x2000 + 300], 0);
  assert.equal(String.fromCharCode(cpu.mem[plan.digits], cpu.mem[plan.digits + 1], cpu.mem[plan.digits + 2]), "000");
}

{
  const a = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const b = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
  const xex = Uint8Array.from([
    ...segment(0x2200, a),
    0xff, 0xff,
    ...segment(0x3300, b),
    0xe0, 0x02, 0xe1, 0x02, 0x00, 0x33,
  ]);
  const plan = buildPlan(xex, messages);
  const { cpu, dest } = runLoader(plan);
  assert.equal(dest, 0x3300);
  for (let i = 0; i < 10; i++) {
    assert.equal(cpu.mem[0x2200 + i], a[i]);
    assert.equal(cpu.mem[0x3300 + i], b[i]);
  }
  assert.equal(cpu.mem[0x2200 + 10], 0);
  assert.equal(cpu.mem[0x32ff], 0);
}

{
  const blocker = Array.from({ length: 200 }, () => 0);
  const xex = Uint8Array.from([
    0xff, 0xff,
    ...segment(0x0800, blocker),
    0xe0, 0x02, 0xe1, 0x02, 0x00, 0x08,
  ]);
  const plan = buildPlan(xex, messages);
  assert.notEqual(plan.origin, 0x0800);
  const { dest } = runLoader(plan);
  assert.equal(dest, 0x0800);
}

{
  const zeros = new Uint8Array(128);
  const framed = frameRecord(zeros);
  assert.equal(framed[0], 0x55);
  assert.equal(framed[1], 0x55);
  assert.equal(framed[2], 0xfc);
  assert.equal(framed[131], 0xfc);
  const one = new Uint8Array(128);
  one[0] = 1;
  assert.equal(frameRecord(one)[131], 0xfd);
  let sum = 0;
  for (let i = 0; i < 128; i++) sum = (sum + 0xff) & 0xff || 0;
  assert.equal(checksum(Uint8Array.from([0xfc, ...Array(128).fill(0xff)])), frameRecord(Uint8Array.from(Array(128).fill(0xff)))[131]);
}

{
  const plan = buildPlan(
    Uint8Array.from([0xff, 0xff, ...segment(0x4000, [0x60]), 0xe0, 0x02, 0xe1, 0x02, 0x00, 0x40]),
    messages,
  );
  const cas = buildCas(plan);
  assert.equal(String.fromCharCode(...cas.subarray(0, 4)), "FUJI");
  let o = 0;
  const chunks: { type: string; aux: number; data: Uint8Array }[] = [];
  while (o < cas.length) {
    const type = String.fromCharCode(...cas.subarray(o, o + 4));
    const len = cas[o + 4] | (cas[o + 5] << 8);
    const aux = cas[o + 6] | (cas[o + 7] << 8);
    chunks.push({ type, aux, data: cas.subarray(o + 8, o + 8 + len) });
    o += 8 + len;
  }
  assert.equal(chunks[0].type, "FUJI");
  assert.equal(chunks[1].type, "baud");
  assert.equal(chunks[1].aux, BAUD);
  const data = chunks.slice(2);
  assert.equal(data.length, plan.totalBlocks);
  assert.equal(data[0].aux, LEADER_MS);
  for (let i = 1; i < data.length; i++) assert.equal(data[i].aux, 3000);
  for (const rec of data) {
    assert.equal(rec.data.length, 132);
    assert.equal(rec.data[0], 0x55);
    assert.equal(rec.data[2], 0xfc);
    assert.equal(checksum(rec.data.subarray(2, 131)), rec.data[131]);
  }
  const boot = new Uint8Array(plan.bootBlocks * 128);
  for (let i = 0; i < plan.bootBlocks; i++) boot.set(data[i].data.subarray(3, 131), i * 128);
  assert.deepEqual(boot, plan.image);
}

{
  assert.equal(sanitizeLine("hola ñoño!!"), "HOLA NONO!!");
  assert.equal(sanitizeLine("1234567890ABCDEFGHIJ"), "1234567890ABCDEF");
}

{
  const plan = buildPlan(
    Uint8Array.from([0xff, 0xff, ...segment(0x4000, [0x60]), 0xe0, 0x02, 0xe1, 0x02, 0x00, 0x40]),
    messages,
  );
  const { encodeWav } = await import("../src/lib/cinta/tape.ts");
  const wav = encodeWav(plan.framed.slice(0, 1));
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  assert.equal(wav[34], 8);
  const rate = wav[24] | (wav[25] << 8) | (wav[26] << 16) | (wav[27] << 24);
  assert.equal(rate, SAMPLE_RATE);
  const samples = wav.subarray(44);
  const window = Math.floor(SAMPLE_RATE * 0.1);
  const half = crossings(samples, 1000, 1000 + window) / 2;
  const hz = half / 0.1;
  assert.ok(Math.abs(hz - MARK_HZ) / MARK_HZ < 0.03, `marca ${hz.toFixed(1)} Hz`);
}

console.log("cinta 800 ok");
