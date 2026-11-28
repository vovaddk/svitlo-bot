/**
 * Renders sample schedule images from the bundled fixtures into ./out so the
 * SVG -> PNG pipeline can be checked visually without Telegram.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseCherkasyPost } from "../src/providers/cherkasy.ts";
import { parseKhmelnytskyiHtml } from "../src/providers/khmelnytskyi.ts";
import { parseYasno } from "../src/providers/yasno.ts";
import { renderScheduleSvg } from "../src/render/svg.ts";
import { svgToPng } from "../src/render/png.ts";
import { renderScheduleText } from "../src/render/text.ts";

mkdirSync("out", { recursive: true });

const kyiv = parseYasno(readFileSync("test/fixtures/yasno/kyiv-902-2026-11-27.json", "utf8")).days;
const khm = parseKhmelnytskyiHtml(readFileSync("test/fixtures/khmelnytskyi/page-2026-11-28.html", "utf8"), Date.now()).days;
const cherkasy = parseCherkasyPost(readFileSync("test/fixtures/cherkasy/post-hpv-28-lystopada.json", "utf8"));

const samples = [
  { file: "kyiv-1.1-uk", lang: "uk" as const, label: "Дім", groupId: "1.1", regionName: "Київ (ДТЕК Київські електромережі)", sourceName: "YASNO", schedule: kyiv[0], nowMinute: 17 * 60 + 5 },
  { file: "khmelnytskyi-1.1-uk", lang: "uk" as const, label: "Батьки", groupId: "1.1", regionName: "Хмельниччина (Хмельницькобленерго)", sourceName: "Хмельницькобленерго", schedule: khm.at(-1) },
  { file: "cherkasy-3.2-en", lang: "en" as const, label: "Smila", groupId: "3.2", regionName: "Cherkasy region incl. Smila (Cherkasyoblenergo)", sourceName: "Cherkasyoblenergo", schedule: cherkasy },
];

for (const s of samples) {
  const day = s.schedule?.day ?? "2026-11-28";
  const svg = renderScheduleSvg({ ...s, day, botUsername: "svitlo_demo_bot" });
  writeFileSync(`out/${s.file}.svg`, svg);
  writeFileSync(`out/${s.file}.png`, svgToPng(svg));
  console.log(`out/${s.file}.png`);
  console.log(renderScheduleText({ ...s, day }).replace(/<[^>]+>/g, ""));
  console.log("---");
}
