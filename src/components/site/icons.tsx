import { forwardRef, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from "react";

/**
 * The app's icon set: solid glyphs drawn on a 16px grid, one weight, no thin
 * outlines. Every screen takes its icons from here. The names are the ones the
 * screens already used; several names may share one drawing.
 */
export type IconProps = Omit<SVGProps<SVGSVGElement>, "ref"> & { size?: number | string };
export type LucideIcon = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

const make = (d: string): LucideIcon => {
  const Icon = forwardRef<SVGSVGElement, IconProps>(({ size = 16, strokeWidth: _w, absoluteStrokeWidth: _a, ...p }: IconProps & { absoluteStrokeWidth?: boolean }, ref) => (
    <svg ref={ref} width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden {...p}>
      <path fillRule="evenodd" d={d} />
    </svg>
  ));
  Icon.displayName = "Icon";
  return Icon;
};

// ── tabs ─────────────────────────────────────────────────────────────────
export const FileText = make("M3 1h6l4 4v10H3zM5 7v1.4h6V7zm0 3v1.4h6V10z");
export const Inbox = make("M7 1h2v5.200h2.600L8 10 4.400 6.200H7zM1.500 9h2v3.800h9V9h2v5.600h-13z");
export const Download = Inbox, DownloadCloud = Inbox, HardDriveDownload = Inbox;
export const Save = Inbox;
export const Film = make("M1 2.500h14v11H1zM2.200 4v1.500h1.500V4zm0 3.200v1.600h1.500V7.200zm0 3.300V12h1.500v-1.500zM12.300 4v1.500h1.500V4zm0 3.200v1.600h1.500V7.200zm0 3.300V12h1.500v-1.500zM6.400 5.400v5.200L10.600 8z");
export const Youtube = Film, Video = Film, FileVideo = Film, ListVideo = Film;
export const AudioWaveform = make("M1 6.500h1.600v3H1zM3.700 4h1.600v8H3.700zM6.400 1.500H8v13H6.400zM9.100 5h1.600v6H9.100zM11.800 3h1.600v10h-1.600zM14.200 6.800h1.300v2.400h-1.300z");
export const AudioLines = AudioWaveform, FileAudio = AudioWaveform;
export const Captions = make("M1 3h14v10H1zM3 8.700v1.500h4V8.700zm5.200 0v1.500H13V8.700zM3 6v1.500h6.500V6zm7.600 0v1.500H13V6z");
export const ArrowLeftRight = make("M2 4.200h8.200V1.600L14.500 5l-4.300 3.400V5.900H2zM14 11.800H5.800v2.600L1.500 11l4.300-3.400v2.500H14z");
export const Wand2 = ArrowLeftRight, Replace = ArrowLeftRight, FileOutput = ArrowLeftRight;
export const Music2 = make("M6 2.200 13.500 1v9.600a2.400 2.100 0 1 1-1.600-2V4.400L7.600 5v7.200a2.400 2.100 0 1 1-1.600-2z");
export const Music = Music2;
export const MessageSquare = make("M1.500 2h13v9H8l-3.600 3.400V11H1.500z");
export const Quote = MessageSquare;
export const Send = make("M14.800 1.200 10.600 14.600 7.400 9.400 14.800 1.200 6 8.200 1.200 6.400z");
export const Clock = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm-.8 3v4.600l3.600 2.100.8-1.300-2.800-1.700V4z");
export const Timer = Clock, History = Clock;
export const Settings = make("M6.800 1h2.400l.4 1.900 1.300.6 1.700-1 1.700 1.700-1 1.700.5 1.300 1.900.4V10l-1.900.4-.5 1.300 1 1.700-1.700 1.700-1.700-1-1.300.5L9.200 15H6.800l-.4-1.400-1.300-.5-1.700 1-1.700-1.700 1-1.700-.5-1.300L1 10V7.600l1.200-.4.5-1.300-1-1.700 1.700-1.700 1.700 1 1.300-.6zM8 5.700a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5z");
export const Clapperboard = make("M1 6h14v8.500H1zM1.100 4.600.7 3l2.500-.7 1.500 1.700zM6.300 3.500 4.800 1.900l2.900-.8 1.500 1.600zM10.800 2.300 9.300.700l2.900-.7L14 1.500zM7 7.700v4.900l4-2.450z");
export const Sparkles = make("M6.500 2 8 6.500 12.500 8 8 9.500 6.500 14 5 9.500.5 8 5 6.500zM12.700 1l.7 1.900 1.900.7-1.900.7-.7 1.900-.7-1.900-1.900-.7 1.900-.7z");

// ── actions ──────────────────────────────────────────────────────────────
export const Plus = make("M7.100 2h1.800v5.100H14v1.800H8.900V14H7.100V8.900H2V7.100h5.100z");
export const Minus = make("M2 7.100h12v1.800H2z");
export const X = make("m3.700 2.500 4.300 4.300 4.300-4.300 1.200 1.200L9.200 8l4.300 4.300-1.200 1.200L8 9.200l-4.300 4.300-1.200-1.200L6.800 8 2.500 3.700z");
export const Check = make("m6.300 12.600-4.400-4.400 1.400-1.400 3 3 6.400-6.400 1.400 1.400z");
export const Search = make("M6.700 1.500a5.200 5.200 0 0 1 4.200 8.200l3.700 3.700-1.300 1.300-3.700-3.700A5.200 5.200 0 1 1 6.700 1.500zm0 1.700a3.500 3.500 0 1 0 0 7 3.500 3.500 0 0 0 0-7z");
export const Pencil = make("m11.200 1.500 3.300 3.300-8.700 8.700-4.300 1 1-4.300z");
export const Trash2 = make("M6 1h4l.7 1.300H14V4H2V2.300h3.300zM3 5.200h10L12.200 15H3.800zm3 1.600.3 6.400h1.100l-.2-6.400zm2.800 0-.2 6.400h1.100l.3-6.400z");
export const Copy = make("M5.500 1H14v10h-2V3H5.500zM2 4.500h8.500V15H2z");
export const ClipboardCopy = Copy;
export const Undo2 = make("M6.500 2.500v3h3a4.300 4.300 0 0 1 0 8.600H5v-1.700h4.500a2.600 2.600 0 0 0 0-5.200h-3v3L1.800 6.400z");
export const Redo2 = make("M9.500 2.500v3h-3a4.300 4.300 0 0 0 0 8.600H11v-1.700H6.500a2.600 2.600 0 0 1 0-5.200h3v3l4.700-3.800z");
export const RotateCcw = make("M8 2.300a5.900 5.900 0 1 1-5.700 7.500l1.700-.5A4.100 4.100 0 1 0 5.300 5l1.900 1.900H1.600V1.300L4 3.700a5.900 5.900 0 0 1 4-1.400z");
/** Earlier versions: the arrow going back, around a clock's hands. */
export const GoBack = make("M8 2.300a5.900 5.900 0 1 1-5.700 7.500l1.700-.5A4.100 4.100 0 1 0 5.300 5l1.900 1.900H1.600V1.300L4 3.700a5.900 5.900 0 0 1 4-1.400zM7.500 5.300h1.500v2.600l1.900 1.100-.75 1.300L7.500 8.750z");
export const RefreshCw = make("M8 1.500a6.500 6.500 0 0 1 4.900 2.200L14.500 2v5H9.600l2-2A4.700 4.700 0 0 0 3.400 7H1.600A6.500 6.500 0 0 1 8 1.500zM1.500 9h4.900l-2 2a4.700 4.700 0 0 0 8.200-2h1.800a6.500 6.500 0 0 1-11.300 3.300L1.500 14z");
export const ArrowUp = make("M8 2.500 13.500 8.500H9.700V13.500H6.300V8.500H2.500z");
export const ArrowDown = make("M8 13.500 13.500 7.500H9.700V2.500H6.300V7.500H2.500z");
export const ArrowLeft = make("M2.500 8 8.500 2.500V6.300H13.500V9.700H8.500V13.500z");
export const ArrowRight = make("M13.500 8 7.500 2.500V6.300H2.500V9.700H7.500V13.500z");
export const ChevronDown = make("M3 5.500h10L8 11z");
export const ChevronLeft = make("M10.500 3v10L5 8z");
export const ChevronRight = make("M5.500 3v10L11 8z");
export const ExternalLink = make("M9 1.500h5.500V7L12.600 5.100 7.700 10 6 8.300l4.900-4.900zM1.500 3.500H7v1.800H3.300v7.400h7.400V9h1.800v5.500h-11z");
export const Upload = make("M7 10h2V5h2.600L8 1 4.400 5H7zM1.500 9h2v3.800h9V9h2v5.600h-13z");
export const UploadCloud = Upload, FileUp = Upload;
export const FileDown = Inbox;
export const MoreHorizontal = make("M1.500 6.400h3.200v3.200H1.500zm4.900 0h3.200v3.200H6.400zm4.900 0h3.200v3.200h-3.200z");
export const GripVertical = make("M5 2h2v2H5zm4 0h2v2H9zM5 7h2v2H5zm4 0h2v2H9zM5 12h2v2H5zm4 0h2v2H9z");
export const Maximize2 = make("M9 1.500h5.500V7l-2-2-3 3L8 6.500l3-3zM7 14.500H1.500V9l2 2 3-3L8 9.500l-3 3z");
export const Shrink = make("M14.500 2.800 11.300 6l1.900 1.900H8V2.700l2 2 3.200-3.200zM1.500 13.200 4.700 10 2.800 8.100H8v5.200l-2-2-3.200 3.200z");
export const Scissors = make("M4 1.500a2.700 2.700 0 0 1 2.400 3.900L8 7l5-5h1.800L6.400 10.600a2.700 2.700 0 1 1-1.700-1.700L6.300 7.300 5.100 6.100A2.700 2.700 0 1 1 4 1.500zm0 1.600a1.100 1.100 0 1 0 0 2.200 1.100 1.100 0 0 0 0-2.200zm0 7.600a1.100 1.100 0 1 0 0 2.200 1.100 1.100 0 0 0 0-2.200zM9.300 8.900l5.500 5.100H13L8.100 10z");
export const LogOut = make("M1.500 2H8v1.800H3.300v8.400H8V14H1.500zM10 4l4.500 4L10 12V9.200H5.500V6.800H10z");
export const LogIn = make("M14.500 2H8v1.800h4.700v8.400H8V14h6.500zM6.500 4 11 8l-4.500 4V9.200H2V6.800h4.500z");
export const Power = make("M7.100 1h1.800v7H7.100zM4.700 2.900l.9 1.600a4.500 4.500 0 1 0 4.800 0l.9-1.600a6.300 6.300 0 1 1-6.600 0z");

// ── play ─────────────────────────────────────────────────────────────────
export const Play = make("M4 2.200v11.600L13.500 8z");
export const Pause = make("M3.500 2.500h3.200v11H3.500zm5.800 0h3.200v11H9.300z");
export const Square = make("M3 3h10v10H3z");
export const SkipBack = make("M3 2.500h2v11H3zM13 2.500v11L5.500 8z");
export const SkipForward = make("M11 2.500h2v11h-2zM3 2.500v11L10.500 8z");
export const PlayCircle = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zM6.300 4.800v6.400L11.500 8z");
export const Volume2 = make("M1 5.500h3L8 2v12l-4-3.500H1zM10 5.200c1.500 1.500 1.500 4.100 0 5.600l1 1c2.100-2.100 2.100-5.500 0-7.600zm2.300-2.300c2.800 2.800 2.800 7.400 0 10.200l1 1c3.400-3.400 3.400-8.800 0-12.200z");
export const VolumeX = make("M1 5.500h3L8 2v12l-4-3.500H1zM9.700 6.300l1-1L12.300 7l1.600-1.700 1 1L13.300 8l1.600 1.700-1 1L12.300 9l-1.600 1.700-1-1L11.300 8z");
export const Headphones = make("M8 1.500A6.500 6.500 0 0 1 14.500 8v6H10V8.500h2.700V8a4.700 4.700 0 0 0-9.400 0v.5H6V14H1.500V8A6.500 6.500 0 0 1 8 1.500z");
export const Mic = make("M8 1a2.600 2.600 0 0 1 2.600 2.600v4a2.600 2.600 0 0 1-5.200 0v-4A2.600 2.600 0 0 1 8 1zM3 7.300h1.500a3.500 3.500 0 0 0 7 0H13a5 5 0 0 1-4.200 4.900V15H7.200v-2.800A5 5 0 0 1 3 7.300z");
export const Mic2 = Mic;
export const Drum = make("M1.500 6h13v7.500h-13zM3 7.800v4h2.300v-4zm3.800 0v4h2.400v-4zm3.900 0v4H13v-4zM13.800 1l.8 1.300-5 2.700H6.400z");
export const Guitar = make("M12.500 1 15 3.500l-1.300 1.200-.6-.1-3.200 3.200c.7 1.300.3 2.600-.8 3.300-.7.400-.8.9-1 1.600-.5 2-3 2.700-4.900.8s-1.200-4.400.8-4.900c.7-.2 1.200-.3 1.600-1 .7-1.100 2-1.500 3.300-.8l3.200-3.200-.1-.6zM6 8.700a1.300 1.300 0 1 0 0 2.600 1.300 1.300 0 0 0 0-2.600z");
export const Piano = make("M1 3h14v10H1zM2.500 9v2.500h3V9H4.800V4.500h-.3zm4.300 0H6.500v2.500h3V9H9V4.500H7zm4 0h-.3v2.500h3V4.500H12V9z");

// ── files and places ─────────────────────────────────────────────────────
export const Folder = make("M1 2.800h5.200l1.500 1.700H15v9H1z");
export const FolderOpen = make("M1 2.500h5l1.500 1.700H13v2.300H4L1 12zM4.900 7.700H15.500L13 13.500H1.800z");
export const FolderClosed = Folder;
export const FolderInput = make("M1 2.800h5.200l1.500 1.700H15v9H1zM7.200 6.500v2H4.500v1.600h2.700v2L10.500 9.300z");
export const Image = make("M1 2.500h14v11H1zM2.500 11.900h11L10 6.800l-2.700 3.600-1.500-1.700zM4.700 4.500a1.300 1.300 0 1 0 0 2.600 1.300 1.300 0 0 0 0-2.600z");
export const Images = Image, ImagePlus = Image, StickyNote = FileText, BookOpen = make("M1 2.500c2.500-.5 4.800-.2 6.300 1v10.300C5.800 12.700 3.500 12.400 1 13zM15 2.500c-2.500-.5-4.800-.2-6.300 1v10.300c1.500-1.100 3.800-1.400 6.300-.8z");
export const HardDrive = make("M3.500 2h9L15 9.200V14H1V9.200zM4.700 3.700 3 8.600h10l-1.700-4.900zM11 10.500v1.700h1.800v-1.700z");
export const Cloud = make("M4.500 13A3.500 3.500 0 0 1 4 6a4.500 4.500 0 0 1 8.700 1A3 3 0 0 1 12 13z");
export const CloudOff = make("m2.600 1.400 12 12-1.200 1.200L11.800 13H4.500A3.500 3.500 0 0 1 4 6l.4-.4-3-3zM6.200 4A4.500 4.500 0 0 1 12.700 7a3 3 0 0 1 1.800 4.900z");
export const Globe = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zM5 7.200c.1-1.700.5-3.200 1.200-4.200a5.300 5.300 0 0 0-3.400 4.200zm1.700 0h2.600C9.200 4.800 8.500 3 8 3S6.800 4.800 6.700 7.200zm4.300 0h2.200A5.300 5.300 0 0 0 9.800 3c.7 1 1.100 2.500 1.200 4.200zM5 8.800H2.800A5.300 5.300 0 0 0 6.200 13C5.500 12 5.100 10.500 5 8.800zm1.700 0c.1 2.400.8 4.200 1.300 4.200s1.200-1.800 1.300-4.200zm4.300 0c-.1 1.700-.5 3.200-1.200 4.200a5.300 5.300 0 0 0 3.400-4.200z");
export const Link = make("M9 2.400a3.300 3.300 0 0 1 4.700 4.700L11.300 9.400 10 8.200 12.400 5.900A1.600 1.600 0 0 0 10.200 3.600L7.800 6 6.600 4.700zM7 13.600a3.300 3.300 0 0 1-4.700-4.700L4.700 6.600 6 7.800 3.600 10.100A1.600 1.600 0 0 0 5.800 12.400L8.200 10 9.400 11.300zM9.700 5.200l1.100 1.100-4.500 4.500-1.100-1.100z");
export const Link2 = Link, Layers = make("m8 1 7 3.700-7 3.700-7-3.700zM2.700 7.300 8 10.100l5.300-2.800L15 8.200l-7 3.700-7-3.700zM2.700 10.500 8 13.300l5.300-2.800 1.700.9L8 15.100 1 11.400z");
export const Box = make("M8 .8 14.500 4v8L8 15.200 1.500 12V4zm0 2L4.500 4.500 8 6.200l3.500-1.700zM3.200 5.900v5l4 2V7.800z");
export const Rows3 = make("M2 3h12v2H2zm0 4h12v2H2zm0 4h12v2H2z");
export const ListChecks = Rows3;
export const LayoutGrid = make("M2 2h5v5H2zm7 0h5v5H9zM2 9h5v5H2zm7 0h5v5H9z");
export const RectangleHorizontal = make("M1 4h14v8H1zM2.700 5.700v4.600h10.600V5.700z");

// ── states ───────────────────────────────────────────────────────────────
export const AlertTriangle = make("M8 1.200 15.300 14.500H.700zM7.100 5.500v5h1.800v-5zm0 6v1.700h1.800v-1.700z");
export const TriangleAlert = AlertTriangle;
export const AlertCircle = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zM7.100 4v5h1.800V4zm0 6.200V12h1.800v-1.800z");
export const CheckCircle2 = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm-1.100 10.600 5-5-1.200-1.200-3.800 3.800-1.700-1.700L4 8.700z");
export const HelpCircle = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zM5.300 6.300h1.600c0-.7.5-1.100 1.100-1.100s1.100.4 1.100 1c0 1-1.800 1.200-1.800 3.100h1.500c0-1.300 1.900-1.500 1.900-3.200 0-1.400-1.200-2.300-2.700-2.300S5.300 4.700 5.300 6.300zM7.200 10.400V12h1.700v-1.600z");
export const Circle = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm0 1.700a5.300 5.300 0 1 0 0 10.600A5.300 5.300 0 0 0 8 2.700z");
/** An open ring; the screens turn it with animate-spin. */
export const Loader2 = make("M8 1.200a6.800 6.800 0 1 1-6.800 6.800h1.900A4.900 4.900 0 1 0 8 3.100z");
export const Ban = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zM4.200 5.500a4.600 4.600 0 0 0 6.300 6.300zm7.600 5a4.600 4.600 0 0 0-6.300-6.300z");
export const Lock = make("M4.500 7V5a3.500 3.500 0 0 1 7 0v2H13v7.500H3V7zM6 7h4V5a2 2 0 0 0-4 0z");
export const LockOpen = make("M4.500 7V4.500a3.500 3.500 0 0 1 7-.5H9.900A2 2 0 0 0 6 4.500V7h7v7.500H3V7z");
export const Eye = make("M8 3c3.500 0 6 2.500 7.300 5C14 10.500 11.500 13 8 13S2 10.500.700 8C2 5.500 4.500 3 8 3zm0 1.900a3.100 3.100 0 1 0 0 6.200 3.100 3.100 0 0 0 0-6.200zM8 6.500a1.500 1.500 0 1 1 0 3 1.500 1.500 0 0 1 0-3z");
export const EyeOff = make("m2.800 1.600 11.600 11.600-1.200 1.200-2-2A8 8 0 0 1 8 13C4.500 13 2 10.500.700 8a11 11 0 0 1 2.700-3.500L1.600 2.800zM5.400 6.500a3.100 3.100 0 0 0 4.100 4.100zM5.800 3.300A7.700 7.700 0 0 1 8 3c3.500 0 6 2.500 7.300 5a12 12 0 0 1-1.900 2.700l-2.500-2.500A3.100 3.100 0 0 0 7.800 5.100z");
export const WifiOff = make("m2.600 1.400 12 12-1.200 1.200-5-5-.4.400L6.400 8.400l-3.900-1L1 5.900a10 10 0 0 1 2.900-1.800L1.400 2.600zM8 3.200c2.700 0 5.200 1 7 2.700l-1.500 1.500A7.900 7.900 0 0 0 9 5.300L7 3.300zM8 10.200l2 2-2 2-2-2z");
export const ThumbsUp = make("M1 7h3v7.500H1zM5.300 14.500V7L8 1.200c1.500 0 2.200 1 2 2.300L9.600 6h4.200c.9 0 1.400.8 1.200 1.600l-1.400 5.600c-.2.800-.8 1.300-1.600 1.300z");
export const ThumbsDown = make("M1 1.500h3V9H1zM5.300 1.500V9L8 14.800c1.500 0 2.200-1 2-2.300L9.600 10h4.200c.9 0 1.400-.8 1.200-1.600l-1.400-5.600c-.2-.8-.8-1.300-1.600-1.300z");
export const Zap = make("M9.500 1 3 9h4l-1 6 7-8.500H8.500z");
export const Star = make("m8 1 2.100 4.600 5 .6-3.700 3.400 1 5L8 12.100l-4.400 2.500 1-5L.900 6.200l5-.6z");
export const Heart = make("M8 14.200 2 8.300a3.700 3.700 0 0 1 5.300-5.200L8 3.800l.7-.7A3.700 3.700 0 0 1 14 8.300z");
export const Bell = make("M8 1a4.500 4.500 0 0 1 4.500 4.500V9L14 11.500H2L3.500 9V5.500A4.500 4.500 0 0 1 8 1zM6 12.800h4a2 2 0 0 1-4 0z");
export const Radio = make("M8 5.700a2.300 2.300 0 1 1 0 4.600 2.300 2.300 0 0 1 0-4.600zM4.100 3.300l1.200 1.200a5 5 0 0 0 0 7l-1.200 1.200a6.600 6.600 0 0 1 0-9.400zm7.800 0a6.600 6.600 0 0 1 0 9.400l-1.200-1.200a5 5 0 0 0 0-7z");

// ── people, plans, machine ───────────────────────────────────────────────
export const User = make("M8 1a3.500 3.500 0 1 1 0 7 3.500 3.500 0 0 1 0-7zM1.500 15c0-3.500 2.700-5.800 6.500-5.800s6.500 2.300 6.500 5.800z");
export const Users = make("M5.500 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM0 14c0-3 2.200-5 5.500-5S11 11 11 14zM10.500 2.500a2.700 2.700 0 1 1 0 5.400c1.300-1.500 1.300-3.900 0-5.400zM11.200 9c2.900 0 4.800 1.900 4.800 5h-3.500c0-2-.4-3.700-1.300-5z");
export const Key = make("M10.500 1a4.500 4.500 0 1 1-1.700 8.700L7.500 11H6v1.500H4.500V14l-1 1H1v-2.500l5.300-5.300A4.500 4.500 0 0 1 10.500 1zm1 2.200a1.400 1.400 0 1 0 0 2.800 1.400 1.400 0 0 0 0-2.800z");
export const KeyRound = Key, Crown = make("M1 4l3.700 3L8 2l3.300 5L15 4l-1.500 7.500h-11zM2.500 12.700h11v1.600h-11z");
export const Gift = make("M7.100 5H1.500v3h5.600zM8.900 5h5.600v3H8.900zM2.500 9.300h4.600v5.200H2.500zM8.900 9.300h4.600v5.200H8.900zM8 4.300C6.500 1 3.500.800 3.500 2.700c0 1.200 2 1.600 4.500 1.600 2.500 0 4.500-.4 4.500-1.600C12.500.800 9.500 1 8 4.300z");
export const PartyPopper = Gift, Percent = make("M4.200 2a2.500 2.500 0 1 1 0 5 2.500 2.500 0 0 1 0-5zM11.800 9a2.500 2.500 0 1 1 0 5 2.500 2.500 0 0 1 0-5zM11.500 2h2L4.500 14h-2z");
export const Coins = make("M6 2c3 0 5 .9 5 2.200S9 6.400 6 6.400 1 5.500 1 4.200 3 2 6 2zM1 6c1 .9 2.800 1.500 5 1.500V11C3 11 1 10.100 1 8.800zM10 7.600c3 0 5 .9 5 2.200s-2 2.200-5 2.200-5-.9-5-2.200 2-2.200 5-2.200zM5 11.700c1 .9 2.800 1.500 5 1.500s4-.6 5-1.500c0 1.700-2 2.800-5 2.800s-5-1.100-5-2.800z");
export const Shield = make("M8 1 14 3v5c0 3.500-2.500 6-6 7-3.500-1-6-3.500-6-7V3z");
export const ShieldCheck = make("M8 1 14 3v5c0 3.500-2.500 6-6 7-3.500-1-6-3.500-6-7V3zm-.8 9.700 4.300-4.300-1.200-1.200-3.100 3.100-1.500-1.500-1.200 1.200z");
export const ShieldAlert = make("M8 1 14 3v5c0 3.500-2.500 6-6 7-3.500-1-6-3.500-6-7V3zM7.100 4.300v4.500h1.800V4.300zm0 5.700v1.700h1.800V10z");
export const Mail = make("M1 3h14l-7 5.500zM1 5l7 5.500L15 5v8H1z");
export const Monitor = make("M1 2h14v9.500H9.500V13H12v1.500H4V13h2.500v-1.500H1z");
export const MonitorCog = Monitor, MonitorSmartphone = Monitor, MonitorX = make("M1 2h14v9.500H9.500V13H12v1.500H4V13h2.500v-1.500H1zm5.200 2.200L5.100 5.300 6.600 6.800 5.100 8.300l1.100 1.100L7.700 7.900l1.500 1.500 1.100-1.100-1.500-1.500 1.500-1.500-1.100-1.100-1.500 1.500z");
export const Cpu = make("M5 1h1.400v2h1V1h1.300v2h1V1H11v2h2v2h2v1.400h-2v1h2v1.300h-2v1h2V11h-2v2h-2v2H9.700v-2h-1v2H7.400v-2h-1v2H5v-2H3v-2H1V9.700h2v-1H1V7.400h2v-1H1V5h2V3h2zm1 5v4h4V6z");
export const MemoryStick = Cpu, Gauge = make("M8 2.500A7 7 0 0 1 15 9.500c0 1.500-.4 2.900-1.200 4H2.200A7 7 0 0 1 8 2.500zm3.400 3L7.200 8.900a1.500 1.500 0 1 0 1.800 1.700z");
export const Terminal = make("M1 2h14v12H1zM3.200 5l2.600 3-2.600 3h2.200L8 8 5.400 5zM8.500 9.500V11H13V9.500z");
export const TerminalSquare = Terminal, Workflow = Layers, PlugZap = Zap, TrendingUp = make("M1.500 12 6 7.500l2.500 2.500L12 6.500 10 4.500h5v5L13.300 7.800 8.500 12.600 6 10.100l-3 3z");
export const Wrench = make("M14.600 4.100A4 4 0 0 1 9.300 9L4.500 14a1.800 1.800 0 0 1-2.500-2.500l5-4.800a4 4 0 0 1 4.900-5.300L9.700 3.600l.4 2.300 2.300.4z");
export const Bug = make("M5.500 3.500a2.500 2.500 0 0 1 5 0zM4.500 4.700h7l.6 2H15v1.600h-2.600v1.200H15v1.600h-2.900A4.300 4.300 0 0 1 8.700 14V7H7.300v7a4.300 4.300 0 0 1-3.400-2.900H1V9.500h2.600V8.300H1V6.700h2.900z");
export const Bot = make("M7.200 1h1.600v2H14v10H2V3h5.200zM5 6v2.500h2V6zm4 0v2.500h2V6zM5 10v1.300h6V10z");
export const LifeBuoy = make("M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1zm0 4.200a2.800 2.800 0 1 0 0 5.600 2.800 2.800 0 0 0 0-5.600zM4.600 3.400 6 4.900a3.800 3.800 0 0 0-1.100 1.200L3.400 4.600zm6.800 0 1.200 1.200-1.500 1.500A3.800 3.800 0 0 0 10 4.900zM3.400 11.400l1.500-1.500A3.800 3.800 0 0 0 6 11.100l-1.400 1.500zm9.200 0-1.200 1.200L10 11.100a3.800 3.800 0 0 0 1.100-1.200z");
export const GraduationCap = make("M8 2 15.500 6 8 10 .5 6zM3.500 8.800 8 11.300l4.500-2.500v3C11.500 13.200 10 14 8 14s-3.500-.8-4.500-2.200zM14 7.500h1.300V12H14z");
export const Lightbulb = make("M8 1a5 5 0 0 1 3 9c-.6.500-.8 1-.8 1.700H5.800C5.800 11 5.600 10.500 5 10A5 5 0 0 1 8 1zM5.800 12.700h4.400V14L9 15H7l-1.200-1z");
export const Scale = make("M7.200 1.500h1.600v1.300l4.700 1L16 9a2.700 2.700 0 0 1-5.200 0l1.600-4-3.600-.700v8.200H12V14H4v-1.500h3.200V4.300L3.600 5l1.600 4A2.700 2.700 0 0 1 0 9l2.500-5.200 4.700-1z");
export const Apple = make("M10.700 1c.1 1-.3 1.900-.8 2.500-.6.700-1.500 1.200-2.300 1.100-.1-.9.300-1.900.8-2.500C9 1.500 9.900 1 10.700 1zM8.200 5.500c.5 0 1.400-.7 2.500-.6 1 0 1.900.5 2.500 1.300-2.200 1.400-1.800 4.500.4 5.300-.5 1.300-1.700 3.400-3 3.400-1 0-1.300-.6-2.400-.6s-1.500.6-2.400.6C4.200 15 2.500 11.700 2.500 9.200c0-2.600 1.700-4.100 3.300-4.100 1 0 1.900.4 2.400.4z");
export const Settings2 = make("M1.500 3.500h6V2h2.300v1.500h4.700v1.700H9.800v1.500H7.500V5.200h-6zM1.500 10.800h2.700V9.300h2.300v1.500h8v1.700h-8V14H4.200v-1.500H1.500z");
export const SlidersHorizontal = Settings2, Hash = make("M5.500 1.500h1.800L6.900 5h2.500l.4-3.500h1.800L11.200 5H14v1.700h-3l-.3 2.600h2.800V11h-3l-.4 3.500H8.300L8.700 11H6.200l-.4 3.500H4L4.400 11H2V9.300h2.600l.3-2.600H2.500V5h2.600zM6.700 6.700l-.3 2.600h2.500l.3-2.600z");
export const Heading = make("M2.500 2h2.300v4.900h6.400V2h2.300v12h-2.300V9H4.800v5H2.500z");
export const Dices = make("M2 2h12v12H2zM4 4v2h2V4zm6 0v2h2V4zM7 7v2h2V7zm-3 3v2h2v-2zm6 0v2h2v-2z");
export const Stamp = make("M8 1a3 3 0 0 1 2.300 4.900c-.6.700-.8 1.300-.8 2.100h3.500v3.500H3V8h3.500c0-.8-.2-1.400-.8-2.100A3 3 0 0 1 8 1zM2.500 12.800h11v1.700h-11z");
export const Camera = make("M5.500 2.500h5l1 1.800H15v9.200H1V4.300h3.500zM8 5.700a3 3 0 1 0 0 6 3 3 0 0 0 0-6z");
