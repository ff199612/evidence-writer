/**
 * Export layout configuration. Replaces the hardcoded GB/T 9704 values in
 * export.ts so users can pick a preset or fine-tune fonts/spacing/margins when
 * no original DOCX exists (fidelity export always wins when a source is present).
 */

export type LayoutPreset = 'gov' | 'standard' | 'custom';

export interface ExportLayout {
  preset: LayoutPreset;
  titleFont: string;
  titleSize: number;      // half-points; 44 = 22pt
  bodyFont: string;
  bodySize: number;       // half-points; 32 = 16pt
  lineSpacing: number;    // twips, exact line rule
  firstLineIndent: number;// twips
  marginTop: number;      // mm
  marginBottom: number;   // mm
  marginLeft: number;     // mm
  marginRight: number;    // mm
  pageSize: 'A4' | 'Letter';
}

/** GB/T 9704-2012 党政机关公文格式 — the existing hardcoded default. */
export const GOV_LAYOUT: ExportLayout = {
  preset: 'gov',
  titleFont: '方正小标宋简体',
  titleSize: 44,
  bodyFont: '仿宋_GB2312',
  bodySize: 32,
  lineSpacing: 560,
  firstLineIndent: 640,
  marginTop: 37,
  marginBottom: 35,
  marginLeft: 28,
  marginRight: 26,
  pageSize: 'A4',
};

/** Plain business document — common Word defaults, no special first-line indent. */
export const STANDARD_LAYOUT: ExportLayout = {
  preset: 'standard',
  titleFont: '微软雅黑',
  titleSize: 32,
  bodyFont: '宋体',
  bodySize: 24,
  lineSpacing: 360,
  firstLineIndent: 0,
  marginTop: 25,
  marginBottom: 25,
  marginLeft: 25,
  marginRight: 25,
  pageSize: 'A4',
};

export function presetLayout(preset: LayoutPreset): ExportLayout {
  if (preset === 'standard') return { ...STANDARD_LAYOUT };
  return { ...GOV_LAYOUT };
}

const PRESETS: LayoutPreset[] = ['gov', 'standard', 'custom'];
const SIZES: ExportLayout['pageSize'][] = ['A4', 'Letter'];

/** Normalize untrusted UI/config input; keep preset defaults for missing fields. */
export function normalizeLayout(value: unknown): ExportLayout {
  const input = (value && typeof value === 'object' ? value : {}) as Partial<ExportLayout>;
  const preset = PRESETS.includes(input.preset as LayoutPreset)
    ? (input.preset as LayoutPreset)
    : 'gov';
  const base = preset === 'custom' ? { ...GOV_LAYOUT, preset: 'custom' as LayoutPreset } : presetLayout(preset);

  const num = (raw: unknown, fallback: number, min: number, max: number): number => {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
    return Math.min(max, Math.max(min, Math.round(raw)));
  };
  const str = (raw: unknown, fallback: string): string => {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed.length <= 40 ? trimmed : fallback;
  };

  return {
    preset,
    titleFont: str(input.titleFont, base.titleFont),
    titleSize: num(input.titleSize, base.titleSize, 12, 96),
    bodyFont: str(input.bodyFont, base.bodyFont),
    bodySize: num(input.bodySize, base.bodySize, 12, 72),
    lineSpacing: num(input.lineSpacing, base.lineSpacing, 200, 1200),
    firstLineIndent: num(input.firstLineIndent, base.firstLineIndent, 0, 2000),
    marginTop: num(input.marginTop, base.marginTop, 10, 60),
    marginBottom: num(input.marginBottom, base.marginBottom, 10, 60),
    marginLeft: num(input.marginLeft, base.marginLeft, 10, 60),
    marginRight: num(input.marginRight, base.marginRight, 10, 60),
    pageSize: SIZES.includes(input.pageSize as ExportLayout['pageSize'])
      ? (input.pageSize as ExportLayout['pageSize'])
      : base.pageSize,
  };
}

export function defaultExportLayout(): ExportLayout {
  return { ...GOV_LAYOUT };
}
