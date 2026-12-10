// Source grading: how much weight a web source carries when it is used to
// confirm a political or professional formulation.
//
// The question this answers is narrow and severe. A bank's internal material
// saying "谋篇定策" proves nothing; the same words in a 求是 article still prove
// nothing, because 求是 never wrote them. Only a handful of domains settle a
// formulation question, and the difference between "某财经媒体报道" and
// "中国政府网全文播发" is the whole point.
//
// So rather than whitelisting a few domains and discarding everything else, we
// grade every source and let the caller decide: a formulation is only marked
// wrong when an official or regulator source disagrees. Lower grades are kept
// for context and shown to the author with their grade attached.

export type SourceGrade = 'official' | 'regulator' | 'media' | 'other';

/**
 * Central Party and state publishing channels.
 *
 * Exact suffixes, not substrings: `gov.cn` must not match `fakegov.cn`, and a
 * lookalike is exactly what an unreliable page would use.
 */
const OFFICIAL_DOMAINS = [
  'gov.cn',            // 中国政府网及各级政务门户（含 ccps.gov.cn 中央党校等）
  'qstheory.cn',       // 求是网
  'people.com.cn',     // 人民网
  'xinhuanet.com',     // 新华网
  'news.cn',           // 新华社
  '12371.cn',          // 共产党员网
  'dangjian.cn',       // 党建网
  'cpc.people.com.cn', // 中国共产党新闻网
  'nopss.gov.cn',      // 全国哲学社会科学工作办公室
  'cssn.cn',           // 中国社会科学网
];

/** Regulators whose wording settles financial terminology. */
const REGULATOR_DOMAINS = [
  'pbc.gov.cn',        // 中国人民银行
  'nfra.gov.cn',       // 国家金融监督管理总局
  'csrc.gov.cn',       // 中国证监会
  'mof.gov.cn',        // 财政部
  'ndrc.gov.cn',       // 国家发展改革委
  'stats.gov.cn',      // 国家统计局
  'safe.gov.cn',       // 国家外汇管理局
  'beijing.gov.cn',    // 北京市人民政府
];

/** Recognised news organisations: usable as corroboration, never as authority. */
const MEDIA_DOMAINS = [
  'chinadaily.com.cn', 'cctv.com', 'cnr.cn', 'ce.cn', 'china.com.cn',
  'stcn.com', 'cs.com.cn', 'cnstock.com', 'yicai.com', 'caixin.com',
  '21jingji.com', 'eeo.com.cn', 'financialnews.com.cn',
];

export const GRADE_LABEL: Record<SourceGrade, string> = {
  official: '中央权威',
  regulator: '监管部门',
  media: '媒体报道',
  other: '其他来源',
};

/** Only these two can contradict a formulation. Media cannot. */
export function isAuthoritative(grade: SourceGrade): boolean {
  return grade === 'official' || grade === 'regulator';
}

function hostOf(url: string): string {
  try {
    // `new URL` needs a scheme; search results sometimes omit it.
    const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function matches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Grade a URL by its host.
 *
 * Subdomains inherit their parent's grade (`beijing.pbc.gov.cn` is a regulator),
 * which is why the match is suffix-based on a dot boundary. A host that merely
 * contains the string does not qualify.
 */
export function gradeSource(url: string): SourceGrade {
  const host = hostOf(url);
  if (!host) return 'other';
  // Regulators first. Every central regulator sits under gov.cn, so the generic
  // rule would swallow them and call 人民银行 a plain government portal — losing
  // the distinction that matters most in a financial document.
  if (REGULATOR_DOMAINS.some((d) => matches(host, d))) return 'regulator';
  if (OFFICIAL_DOMAINS.some((d) => matches(host, d))) return 'official';
  if (MEDIA_DOMAINS.some((d) => matches(host, d))) return 'media';
  return 'other';
}

/**
 * Domains worth asking a search engine about when checking a formulation.
 *
 * Used as a soft bias rather than a filter: the query gets a site hint, but
 * results are still graded, because an official site occasionally quotes a
 * media report verbatim and the grade follows the host, not the intent.
 */
export const OFFICIAL_QUERY_HINTS = ['site:gov.cn', 'site:qstheory.cn', 'site:people.com.cn', 'site:xinhuanet.com'];
