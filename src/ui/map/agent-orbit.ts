import type { BoardEventV1 } from "../../contracts/board-snapshot";
import { svgEl } from "./svg-util";

/**
 * Орбита работающих субагентов вокруг узла станции «agents» (UI — «Subagents» /
 * «Агенты»). Модуль не знает про RPC, опрос и компоновку: получает готовые
 * события снимка, центр, радиус, размер и nowMs, возвращает SVG-группу.
 *
 * Показываем только текущие running-события childSession станции agents.
 * Как только событие переходит в done/error/unknown или исчезает из снимка,
 * аватар исчезает на следующем рендере: SVG пересобирается целиком.
 * Анимация — CSS motion path (offset-path) и CSS-keyframes лица, обе с
 * отрицательной задержкой от nowMs, поэтому перерисовка не сбрасывает фазу.
 *
 * 0.3.6: лицо — полный наблюдённый набор wf-face ZCode (выражения dots/pill/
 * happy/sleepy/focused/sad/confused, движения blink/closed-blink/morph/float/
 * shake/dot-float/hop). Расписание и фаза детерминированы от hash32(event.key)
 * и nowMs, поэтому одновременные агенты не синхронизируются; reduce — статичное
 * выражение без анимаций. Цвет тела — из палитры ZCode, без одинаковых у
 * одновременных агентов.
 *
 * 0.3.6-фикс: выражение/движение переключает CSS-цикл, а не перерисовка SVG.
 * В живом хосте снимок стабилен (ревизия растёт только при смене содержимого),
 * поэтому data-expression, посчитанный при рендере, замирает на одном ролике.
 * На каждый аватар генерируются свои keyframes по перестановке и animation-delay
 * из фазы: цикл идёт от часов страницы, офф-ДОМ и без таймеров.
 */

const TAU = Math.PI * 2;

/** Сколько аватаров максимум рисуем на орбите. */
const MAX_ORBIT_AGENTS = 8;
/** Полный оборот орбиты — 12 с. */
const ORBIT_LAP_MS = 12_000;

/** Выражения лица — наблюдённый набор wf-face ZCode. */
const FACE_EXPRESSIONS = ["pill", "dots", "happy", "sleepy", "focused", "sad", "confused"] as const;
type FaceExpression = (typeof FACE_EXPRESSIONS)[number];

/** Ролик лица: выражение + движение + длительность. Порядок переставляется по ключу. */
interface FaceClip {
  readonly expression: FaceExpression;
  readonly motion: string;
  readonly ms: number;
}

const FACE_CLIPS: ReadonlyArray<FaceClip> = [
  { expression: "pill", motion: "scanning", ms: 2800 },
  { expression: "happy", motion: "float", ms: 3200 },
  { expression: "focused", motion: "morph", ms: 3600 },
  { expression: "confused", motion: "shake", ms: 3000 },
  { expression: "sleepy", motion: "hop", ms: 3200 },
  { expression: "dots", motion: "dot-float", ms: 3600 },
  { expression: "sad", motion: "morph", ms: 3000 },
  { expression: "pill", motion: "scanning", ms: 2800 },
];
const FACE_CYCLE_MS = FACE_CLIPS.reduce((sum, clip) => sum + clip.ms, 0);

/** Палитра ZCode для тела аватара. */
const FACE_PALETTE: ReadonlyArray<string> = [
  "#54B9A6",
  "#F19D38",
  "#6464EF",
  "#885CF5",
  "#3C82F6",
  "#ED712E",
  "#EB4699",
  "#5BC67A",
  "#EA4045",
];

export interface OrbitAgent {
  readonly key: string;
}

export interface AgentOrbitOptions {
  readonly events: readonly BoardEventV1[];
  readonly center: { readonly x: number; readonly y: number };
  readonly orbitRadius: number;
  readonly avatarSize: number;
  readonly nowMs: number;
  readonly reducedMotion: boolean;
  readonly lapMs?: number;
}

/** Детерминированный 32-битный хеш ключа события (FNV-1a). */
function hash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function startedMs(event: BoardEventV1): number {
  const ms = event.startedAt === null ? Number.NaN : Date.parse(event.startedAt);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Выбирает работающих субагентов: только childSession станции agents со
 * статусом running, дедупликация по event.key, лимит 8 самых новых по
 * startedAt. Возвращает в хронологическом порядке: индекс i задаёт угол.
 */
export function selectRunningAgents(
  events: readonly BoardEventV1[],
  max?: number,
): OrbitAgent[] {
  const MAX = max ?? MAX_ORBIT_AGENTS;
  const seen = new Set<string>();
  const running = events.filter(
    (event) =>
      event.kind === "childSession" &&
      event.station === "agents" &&
      event.status === "running" &&
      !seen.has(event.key) &&
      (seen.add(event.key), true),
  );
  const newest = [...running]
    .sort((a, b) => startedMs(b) - startedMs(a) || a.key.localeCompare(b.key))
    .slice(0, MAX);
  // Для отрисовки — хронологический порядок; индекс i задаёт угол.
  return newest.sort((a, b) => startedMs(a) - startedMs(b) || a.key.localeCompare(b.key));
}

/**
 * Детерминированная перестановка роликов: порядок зависит только от ключа.
 * Свой порядок у каждого аватара — антисинхрон одновременно работающих.
 */
function faceOrder(seed: number): number[] {
  const order = FACE_CLIPS.map((_, index) => index);
  let state = seed >>> 0 || 1;
  for (let index = order.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swap = state % (index + 1);
    const tmp = order[index];
    order[index] = order[swap];
    order[swap] = tmp;
  }
  return order;
}

/** Ролик в момент nowMs: фаза и порядок переставлены по ключу. */
function faceClipAt(order: readonly number[], phaseMs: number, nowMs: number): FaceClip {
  const t = (nowMs + phaseMs) % FACE_CYCLE_MS;
  let acc = 0;
  for (const index of order) {
    acc += FACE_CLIPS[index].ms;
    if (t < acc) return FACE_CLIPS[index];
  }
  return FACE_CLIPS[order[order.length - 1]];
}

/**
 * Keyframes одного ролика: виден только в своём сегменте цикла. Границы сегмента
 * зависят от перестановки, поэтому keyframes генерируются на аватар (index).
 * Короткий (2 мс) fade на границе не даёт двум выражениям быть видимыми вместе.
 */
function faceCycleKeyframes(name: string, clipIndex: number, order: readonly number[]): string {
  let start = 0;
  let end = 0;
  let acc = 0;
  for (const index of order) {
    const ms = FACE_CLIPS[index].ms;
    if (index === clipIndex) {
      start = acc;
      end = acc + ms;
      break;
    }
    acc += ms;
  }
  const pct = (ms: number): string => `${((ms / FACE_CYCLE_MS) * 100).toFixed(4)}%`;
  const fade = Math.min(2, Math.max(1, Math.floor(FACE_CYCLE_MS * 0.0001)));
  const stops: string[] = [];
  if (start === 0) {
    stops.push("0% { opacity: 1; }");
  } else {
    stops.push("0% { opacity: 0; }");
    stops.push(`${pct(start)} { opacity: 0; }`);
    stops.push(`${pct(start + fade)} { opacity: 1; }`);
  }
  if (end >= FACE_CYCLE_MS) {
    stops.push("100% { opacity: 1; }");
  } else {
    stops.push(`${pct(end)} { opacity: 1; }`);
    stops.push(`${pct(end + fade)} { opacity: 0; }`);
    stops.push("100% { opacity: 0; }");
  }
  return `@keyframes ${name} { ${stops.join(" ")} }`;
}

/** Цвет тела: hash % 9, при конфликте — следующий свободный индекс. */
function allocateFaceColor(seed: number, used: ReadonlySet<number>): number {
  let index = seed % FACE_PALETTE.length;
  while (used.has(index)) index = (index + 1) % FACE_PALETTE.length;
  return index;
}

/** Группа одного выражения по наблюдённой геометрии wf-face ZCode. */
function faceEyeGroup(expression: FaceExpression): SVGGElement {
  const group = svgEl("g", { "data-eye-expression": expression }) as SVGGElement;
  const rect = (x: number, y: number, width: number, height: number, rx: number): void => {
    group.append(svgEl("rect", { x: String(x), y: String(y), width: String(width), height: String(height), rx: String(rx) }));
  };
  const circle = (cx: number, cy: number, r: number): void => {
    group.append(svgEl("circle", { cx: String(cx), cy: String(cy), r: String(r) }));
  };
  const path = (d: string, tx: number): void => {
    group.append(svgEl("path", { d, transform: `translate(${String(tx)} 0)` }));
  };
  switch (expression) {
    case "pill":
      rect(7, 6, 4, 6, 2);
      rect(13, 6, 4, 6, 2);
      break;
    case "dots":
      circle(5, 10, 1.5);
      circle(10, 10, 1.5);
      circle(15, 10, 1.5);
      break;
    case "happy":
      path("M0 11 V8 A2 2 0 0 1 4 8 V11 Z", 7);
      path("M0 11 V8 A2 2 0 0 1 4 8 V11 Z", 13);
      break;
    case "sleepy":
      path("M0 8 L4 7 V9 A2 2 0 0 1 0 9 Z", 7);
      path("M0 7 L4 8 V9 A2 2 0 0 1 0 9 Z", 13);
      break;
    case "focused":
      path("M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z", 7);
      path("M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z", 13);
      break;
    case "sad":
      path("M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z", 7);
      path("M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z", 13);
      break;
    case "confused":
      rect(7, 6, 4, 6, 2);
      rect(13, 8, 4, 4, 2);
      break;
  }
  return group;
}

/**
 * Глаза: все 8 роликов существуют одновременно как .lm-face-clip, CSS-цикл
 * переключает их opacity по расписанию (перестановка и фаза зашиты в keyframes
 * и animation-delay). Вложенные группы дают независимые движения (моргание,
 * взгляд, morph, float/shake/hop) без конфликта transform.
 */
function buildFaceEyes(
  order: readonly number[],
  index: number,
  phaseMs: number,
  reducedMotion: boolean,
): { readonly eyes: SVGGElement; readonly styleText: string } {
  const eyes = svgEl("g", { class: "lm-face-eyes" }) as SVGGElement;
  const lids = svgEl("g", { class: "lm-face-lids" }) as SVGGElement;
  const keyframes: string[] = [];
  for (const clipIndex of order) {
    const clip = FACE_CLIPS[clipIndex];
    const clipGroup = svgEl("g", {
      class: "lm-face-clip",
      "data-face-clip": String(clipIndex),
      "data-motion": clip.motion,
      "data-eye-expression": clip.expression,
    }) as SVGGElement;
    const morph = svgEl("g", { class: "lm-face-morph" }) as SVGGElement;
    const float = svgEl("g", { class: "lm-face-float" }) as SVGGElement;
    morph.append(float);
    float.append(faceEyeGroup(clip.expression));
    clipGroup.append(morph);
    if (!reducedMotion) {
      const name = `lm-face-cycle-${String(index)}-${String(clipIndex)}`;
      clipGroup.style.animation = `${name} ${String(FACE_CYCLE_MS)}ms linear infinite`;
      clipGroup.style.animationDelay = `-${String(phaseMs)}ms`;
      keyframes.push(faceCycleKeyframes(name, clipIndex, order));
    }
    lids.append(clipGroup);
  }
  const closed = svgEl("g", { class: "lm-face-closed" }) as SVGGElement;
  closed.append(svgEl("rect", { x: "7", y: "8", width: "4", height: "2", rx: "1" }));
  closed.append(svgEl("rect", { x: "13", y: "8", width: "4", height: "2", rx: "1" }));
  eyes.append(lids, closed);
  return { eyes, styleText: keyframes.join("\n") };
}

/**
 * Собирает группу орбиты. Возвращает null, если работающих субагентов нет
 * (пустую группу в DOM не добавляем).
 */
export function createAgentOrbit(options: AgentOrbitOptions): SVGGElement | null {
  const { center, orbitRadius, avatarSize, nowMs, reducedMotion } = options;
  const lapMs = options.lapMs ?? ORBIT_LAP_MS;
  const agents = selectRunningAgents(options.events);
  if (agents.length === 0) return null;

  const count = agents.length;
  const step = TAU / count;
  const common = reducedMotion ? 0 : ((nowMs % lapMs) / lapMs) * TAU;
  const usedColors = new Set<number>();

  const orbit = svgEl("g", { class: "map-agent-orbit" }) as SVGGElement;

  // CSS Motion Path требует path("…"): сырой «M … A …» браузер отбрасывает.
  const orbitPath = `path("M ${String(center.x)} ${String(center.y - orbitRadius)} A ${String(orbitRadius)} ${String(orbitRadius)} 0 1 1 ${String(center.x)} ${String(center.y + orbitRadius)} A ${String(orbitRadius)} ${String(orbitRadius)} 0 1 1 ${String(center.x)} ${String(center.y - orbitRadius)}")`;

  for (let index = 0; index < count; index += 1) {
    const agent = agents[index];
    const angle = common + index * step;
    const x = center.x + orbitRadius * Math.sin(angle);
    const y = center.y - orbitRadius * Math.cos(angle);
    const rawDeg = ((angle * 180) / Math.PI) % 360;
    const roundedDeg = Math.round((rawDeg < 0 ? rawDeg + 360 : rawDeg) * 10) / 10;
    const angleDeg = roundedDeg >= 360 ? 0 : roundedDeg;
    const phaseMs = ((angle / TAU) * lapMs) % lapMs;
    const seed = hash32(agent.key);
    const blinkMs = (nowMs + seed) % 2800;
    const glanceMs = (nowMs + seed * 3) % 6400;
    const moveMs = (nowMs + seed * 5) % 4800;

    // Расписание лица: перестановка роликов и фаза из ключа. Перестановка и
    // фаза зашиваются в сгенерированные keyframes и animation-delay, поэтому
    // цикл идёт от часов страницы даже без перерисовки. При reduce — статичное
    // выражение без анимаций.
    const order = faceOrder(seed);
    const facePhaseMs = (seed >>> 8) % FACE_CYCLE_MS;
    const clip = reducedMotion ? null : faceClipAt(order, facePhaseMs, nowMs);
    const expression: FaceExpression =
      clip?.expression ?? FACE_EXPRESSIONS[seed % FACE_EXPRESSIONS.length];
    const motion = clip?.motion ?? "still";
    const colorIndex = allocateFaceColor(seed, usedColors);
    usedColors.add(colorIndex);
    const color = FACE_PALETTE[colorIndex];
    const faceClips = order
      .map((clipIndex) => `${FACE_CLIPS[clipIndex].expression}:${FACE_CLIPS[clipIndex].motion}:${String(FACE_CLIPS[clipIndex].ms)}`)
      .join(",");

    const item = svgEl("g", {
      class: "map-agent-orbit__item",
      "data-agent-avatar": "true",
      "data-agent-key": agent.key,
      "data-agent-status": "running",
      "data-orbit-index": String(index),
      "data-orbit-count": String(count),
      "data-orbit-radius": String(orbitRadius),
      "data-orbit-size": String(avatarSize),
      "data-orbit-angle": String(angleDeg),
      "data-orbit-x": String(x),
      "data-orbit-y": String(y),
      "data-orbit-motion": reducedMotion ? "static" : "css",
      "data-face-seed": String(seed),
      "data-face-order": order.join(","),
      "data-face-phase": String(facePhaseMs),
      "data-face-clips": faceClips,
      "data-face-now-ms": String(nowMs),
      "data-face-color": color,
    });
    item.style.offsetPath = orbitPath;
    item.style.offsetAnchor = "auto";
    item.style.offsetRotate = "0deg";
    if (reducedMotion) {
      item.style.offsetDistance = `${((angle / TAU) * 100).toFixed(3)}%`;
    } else {
      item.style.setProperty("--lm-orbit-delay", `-${phaseMs.toFixed(1)}ms`);
      item.style.setProperty("--lm-orbit-duration", `${String(lapMs)}ms`);
    }

    const face = svgEl("g", {
      class: "lm-face",
      "data-expression": expression,
      "data-motion": motion,
    });
    face.style.setProperty("--lm-face-body", color);
    face.style.setProperty("--lm-blink-delay", `-${String(blinkMs)}ms`);
    face.style.setProperty("--lm-glance-delay", `-${String(glanceMs)}ms`);
    face.style.setProperty("--lm-move-delay", `-${String(moveMs)}ms`);

    const faceInner = svgEl("g", {
      transform: `translate(${String(-avatarSize / 2)} ${String(-avatarSize / 2)}) scale(${String(avatarSize / 20)})`,
    });
    faceInner.append(
      svgEl("rect", { class: "lm-face-body", x: "0", y: "0", width: "20", height: "20", rx: "7" }),
    );
    const faceEyes = buildFaceEyes(order, index, facePhaseMs, reducedMotion);
    if (faceEyes.styleText !== "") {
      const style = svgEl("style", {}) as SVGStyleElement;
      style.textContent = faceEyes.styleText;
      face.append(style);
    }
    faceInner.append(faceEyes.eyes);
    face.append(faceInner);
    item.append(face);
    orbit.append(item);
  }

  return orbit;
}
