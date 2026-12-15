import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { CrtScreen } from "@/components/crt";
import {
  buildCas,
  buildPlan,
  demoXex,
  formatDuration,
  renderWav,
  runAddress,
  SAMPLE_RATE,
  sanitizeLine,
  tapeSeconds,
  type TapePlan,
} from "@/lib/cinta/tape";

const STORAGE = "cinta800.lines";
const DEFAULTS: [string, string, string] = ["HOLA ATARI", "CINTA 800", "800 BAUDIOS"];

type Loaded = { name: string; bytes: Uint8Array };

function hex(n: number) {
  return `$${n.toString(16).toUpperCase().padStart(4, "0")}`;
}

function stem(name: string) {
  const cut = name.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_");
  return (cut || "CINTA").slice(0, 24).toUpperCase();
}

function mb(records: number) {
  const bytes = 44 + Math.round(tapeSeconds(records) * SAMPLE_RATE);
  return bytes / (1024 * 1024);
}

export function Copier() {
  const [lines, setLines] = useState<[string, string, string]>(DEFAULTS);
  const [hydrated, setHydrated] = useState(false);
  const [file, setFile] = useState<Loaded | null>(null);
  const [hot, setHot] = useState(false);
  const [phase, setPhase] = useState<"idle" | "recording" | "done">("idle");
  const [remaining, setRemaining] = useState<number | null>(null);
  const [casUrl, setCasUrl] = useState<string | null>(null);
  const [wavUrl, setWavUrl] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const job = useRef(0);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((x) => typeof x === "string")) {
          setLines([sanitizeLine(parsed[0]), sanitizeLine(parsed[1]), sanitizeLine(parsed[2])]);
        }
      }
    } catch {
      /* keep defaults */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    localStorage.setItem(STORAGE, JSON.stringify(lines));
  }, [lines, hydrated]);

  const lineKey = lines.join("\n");

  useEffect(() => {
    job.current += 1;
    setPhase("idle");
    setRemaining(null);
    setCasUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setWavUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, [file, lineKey]);

  const analyzed = useMemo(() => {
    if (!file) return null;
    try {
      return { ok: true as const, plan: buildPlan(file.bytes, lines) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo leer el XEX.";
      return { ok: false as const, error: message };
    }
  }, [file, lines]);

  const plan: TapePlan | null = analyzed?.ok ? analyzed.plan : null;
  const shown =
    phase === "idle" || remaining === null ? (plan ? plan.payloadBlocks : null) : remaining;
  const blockLabel = shown === null ? "---" : String(shown).padStart(3, "0");
  const status =
    phase === "recording" ? "quedan" : phase === "done" ? "listo" : plan ? "a grabar" : "sin cinta";

  function setLine(index: 0 | 1 | 2, value: string) {
    setLines((prev) => {
      const next: [string, string, string] = [...prev];
      next[index] = sanitizeLine(value);
      return next;
    });
  }

  async function take(next: File) {
    const bytes = new Uint8Array(await next.arrayBuffer());
    setFile({ name: next.name, bytes });
  }

  async function record() {
    if (!file || !plan || phase === "recording") return;
    const id = ++job.current;
    const snapshot = plan;
    const base = stem(file.name);
    setPhase("recording");
    setRemaining(snapshot.payloadBlocks);
    const cas = buildCas(snapshot);
    const casBlob = new Blob([cas], { type: "application/octet-stream" });
    if (id !== job.current) return;
    setCasUrl(URL.createObjectURL(casBlob));
    const wav = await renderWav(snapshot.framed, (done) => {
      if (id !== job.current) return;
      const payloadDone = Math.max(0, done - snapshot.bootBlocks);
      setRemaining(snapshot.payloadBlocks - payloadDone);
    });
    if (id !== job.current) return;
    setWavUrl(URL.createObjectURL(new Blob([wav], { type: "audio/wav" })));
    setRemaining(0);
    setPhase("done");
    void base;
  }

  const base = file ? stem(file.name) : "CINTA";
  const run = plan ? runAddress(plan.segments) : null;
  const fraction =
    plan && shown !== null && plan.payloadBlocks > 0 ? shown / plan.payloadBlocks : 0;

  return (
    <div className="shell">
      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-6 sm:px-6 sm:py-8">
        <header className="mb-6 max-w-xl">
          <p className="text-xs tracking-[0.22em] text-subtle uppercase">Atari 8 bits</p>
          <h1 className="mt-2 text-4xl leading-none font-medium tracking-tight text-fg sm:text-5xl">
            Cinta 800
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            Graba un ejecutable XEX a 800 baudios. En la tele del Atari salen tres líneas naranjas y, al
            pie, los bloques que faltan.
          </p>
        </header>

        <div className="grid items-start gap-6 lg:grid-cols-2">
          <section className="bezel" aria-label="Vista de la carga">
            <CrtScreen lines={lines} blocks={blockLabel} />
            <div className="transport">
              <div className={phase === "recording" ? "reel spin" : "reel"} aria-hidden>
                <i />
              </div>
              <div className="flex flex-col items-center gap-2">
                <div className="h-px w-full bg-line" />
                <div className="flex items-center gap-2 text-xs tracking-[0.18em] text-subtle uppercase">
                  <span className={phase === "recording" ? "led on" : "led"} />
                  Rec
                </div>
              </div>
              <div className={phase === "recording" ? "reel spin" : "reel"} aria-hidden>
                <i />
              </div>
            </div>
          </section>

          <form
            className="flex flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              void record();
            }}
          >
            <div
              className={hot ? "drop hot" : "drop"}
              onDragOver={(event) => {
                event.preventDefault();
                setHot(true);
              }}
              onDragLeave={() => setHot(false)}
              onDrop={(event) => {
                event.preventDefault();
                setHot(false);
                const next = event.dataTransfer.files[0];
                if (next) void take(next);
              }}
            >
              <Upload className="size-5 text-muted" aria-hidden />
              <p className="text-sm text-fg">{file ? file.name : "Suelta un XEX"}</p>
              <p className="text-xs text-subtle">.xex, .obx o .com</p>
              <div className="mt-1 flex gap-2">
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => inputRef.current?.click()}
                  disabled={phase === "recording"}
                >
                  Elegir archivo
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={phase === "recording"}
                  onClick={() => setFile({ name: "EJEMPLO.XEX", bytes: demoXex() })}
                >
                  Ejemplo
                </button>
              </div>
              <input
                ref={inputRef}
                className="sr-only"
                type="file"
                accept=".xex,.obx,.com,.bin,.exe,application/octet-stream"
                onChange={(event) => {
                  const next = event.target.files?.[0];
                  if (next) void take(next);
                  event.target.value = "";
                }}
              />
            </div>

            {plan && (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <dt className="text-subtle">Programa</dt>
                <dd className="text-right text-fg tabular-nums">{plan.payload.length} B</dd>
                <dt className="text-subtle">Bloques</dt>
                <dd className="text-right text-fg tabular-nums">
                  {plan.payloadBlocks} + {plan.bootBlocks} de cargador
                </dd>
                <dt className="text-subtle">Duración</dt>
                <dd className="text-right text-fg tabular-nums">
                  {formatDuration(plan.seconds)} · WAV {mb(plan.totalBlocks).toFixed(1)} MB
                </dd>
                <dt className="text-subtle">Arranque</dt>
                <dd className="text-right text-fg">{run === null ? "—" : hex(run)}</dd>
              </dl>
            )}

            {analyzed && !analyzed.ok && <p className="text-sm text-danger">{analyzed.error}</p>}
            {plan?.ramNote && <p className="text-sm text-muted">{plan.ramNote}</p>}

            <fieldset className="flex flex-col gap-3" disabled={phase === "recording"}>
              <legend className="mb-1 text-xs tracking-[0.16em] text-subtle uppercase">
                Mensajes naranjas · 16
              </legend>
              {lines.map((line, index) => (
                <label className="field" key={index}>
                  <span className="flex justify-between text-xs text-subtle">
                    <span>Línea {index + 1}</span>
                    <span className="tabular-nums">{line.length}/16</span>
                  </span>
                  <input
                    value={line}
                    maxLength={16}
                    autoCapitalize="characters"
                    spellCheck={false}
                    aria-label={`Línea ${index + 1}, máximo 16 caracteres`}
                    onChange={(event) => setLine(index as 0 | 1 | 2, event.target.value)}
                  />
                </label>
              ))}
            </fieldset>

            <p className="text-xs leading-relaxed text-subtle">
              800 baudios fijos · marca 5327 Hz · espacio 3995 Hz · IRG largo, compatible con el OS.
            </p>

            <button type="submit" className="btn btn-primary" disabled={!plan || phase === "recording"}>
              {phase === "recording" ? "Grabando" : "Grabar cinta"}
            </button>

            {(casUrl || wavUrl) && (
              <div className="flex flex-wrap gap-2">
                {casUrl && (
                  <a className="btn btn-quiet inline-flex items-center gap-2" href={casUrl} download={`${base}.CAS`}>
                    <Download className="size-4" aria-hidden />
                    CAS
                  </a>
                )}
                {wavUrl && (
                  <a className="btn btn-quiet inline-flex items-center gap-2" href={wavUrl} download={`${base}.WAV`}>
                    <Download className="size-4" aria-hidden />
                    WAV
                  </a>
                )}
              </div>
            )}

            <ol className="flex flex-col gap-2 text-sm text-muted">
              <li>1. El CAS va en Altirra o atari800. El WAV, a una cinta o al oído de un 410.</li>
              <li>2. Enciende el Atari con START apretado.</li>
              <li>3. Al beep, pulsa RETURN y dale a PLAY. El pie de la tele cuenta hacia cero.</li>
            </ol>
          </form>
        </div>
      </div>

      <footer className="blockbar">
        <div className="meter" aria-hidden>
          <span style={{ transform: `scaleX(${fraction})` }} />
        </div>
        <p className="text-xs tracking-[0.2em] text-subtle uppercase">Bloques · {status}</p>
        <strong className={phase === "recording" ? "tick" : undefined} key={blockLabel}>
          {blockLabel}
        </strong>
      </footer>
    </div>
  );
}
