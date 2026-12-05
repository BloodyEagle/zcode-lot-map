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
 */

const TAU = Math.PI * 2;

/** Сколько аватаров максимум рисуем на орбите. */
const MAX_ORBIT_AGENTS = 8;
/** Полный оборот орбиты — 12 с. */
const ORBIT_LAP_MS = 12_000;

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
      "data-expression": "pill",
      "data-motion": "scanning",
    });
    face.style.setProperty("--lm-blink-delay", `-${String(blinkMs)}ms`);
    face.style.setProperty("--lm-glance-delay", `-${String(glanceMs)}ms`);

    const faceInner = svgEl("g", {
      transform: `translate(${String(-avatarSize / 2)} ${String(-avatarSize / 2)}) scale(${String(avatarSize / 20)})`,
    });
    faceInner.append(
      svgEl("rect", { class: "lm-face-body", x: "0", y: "0", width: "20", height: "20", rx: "7" }),
    );
    const eyes = svgEl("g", { class: "lm-face-eyes" });
    const bounce = svgEl("g", { class: "lm-face-bounce" });
    const lids = svgEl("g", { class: "lm-face-lids" });
    const pill = svgEl("g", { "data-eye-expression": "pill" });
    pill.append(svgEl("rect", { x: "7", y: "6", width: "4", height: "6", rx: "2" }));
    pill.append(svgEl("rect", { x: "13", y: "6", width: "4", height: "6", rx: "2" }));
    lids.append(pill);
    const closed = svgEl("g", { class: "lm-face-closed" });
    closed.append(svgEl("rect", { x: "7", y: "8", width: "4", height: "2", rx: "1" }));
    closed.append(svgEl("rect", { x: "13", y: "8", width: "4", height: "2", rx: "1" }));
    bounce.append(lids, closed);
    eyes.append(bounce);
    faceInner.append(eyes);
    face.append(faceInner);
    item.append(face);
    orbit.append(item);
  }

  return orbit;
}
