import type { ReactNode, RefObject } from "react";
import { Arriving } from "./Arriving";
import { FlipWall } from "./FlipWall";
import { PassingFiles } from "./Passing";
import { Remarks } from "./Remarks";
import { Sheets } from "./Sheets";
import { Sorting } from "./Sorting";
import { SplitWaves } from "./SplitWaves";
import { Stream } from "./Stream";
import { Together } from "./Together";
import { Watching } from "./Watching";
import type { ToolKey } from "../site/tools";

type Clear = RefObject<HTMLElement | null>;
/** The app's own living backgrounds, one for every tool. `clear` is what is written over
 *  them, and stays clean. The files are the app's (src/components, src/features there). */
const FACE: Record<ToolKey, (clear: Clear, calm?: boolean, bare?: boolean) => ReactNode> = {
  quotes: (clear) => <Sheets clear={clear} />,
  downloads: (clear, calm) => <Sorting clear={clear} calm={calm} sides={calm} />,
  youtube: (clear, calm) => <Arriving clear={clear} calm={calm} />,
  sync: (clear) => <Together clear={clear} />,
  transcribe: (_clear, _calm, bare) => <Stream bare={bare} />,
  music: (_clear, _calm, bare) => <SplitWaves busy={false} room={bare ? 26 : 150} />,
  convert: (_clear, _calm, bare) => <PassingFiles only={null} look={null} free={bare ? 14 : 190} />,
  revisions: (clear, calm) => <Remarks clear={clear} calm={calm} />,
  deliveries: (clear, calm) => <Watching clear={clear} calm={calm} />,
  timetrack: (clear, calm) => <FlipWall clear={clear} calm={calm} />,
};

export default function Backgrounds({ tool, clear, calm, bare }: { tool: ToolKey; clear: Clear; calm?: boolean; /** nothing is written over its middle */ bare?: boolean }) {
  return <>{FACE[tool](clear, calm, bare)}</>;
}
