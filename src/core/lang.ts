export type Lang = 'zh' | 'en';

/** 引擎在某语言上的检索能力档位。档位而非小数，避免伪精确。 */
export type Level = 'strong' | 'medium' | 'weak';

export const LEVEL_VALUE: Record<Level, number> = {
  strong: 1,
  medium: 0.6,
  weak: 0.3,
};

export interface LangScore {
  zh: Level;
  en: Level;
}

export interface LangVector {
  zh: number;
  en: number;
  primary: Lang;
}

const CJK = /[㐀-䶿一-鿿豈-﫿]/g;
const LATIN_WORD = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;

/**
 * 把 query 转成语言向量。
 * 一个英文词约等价两个汉字的信息量，否则 "iPhone 15 评测" 会被判成英文。
 */
export function langVector(input: string): LangVector {
  const text = input.normalize('NFKC');
  const cjk = text.match(CJK)?.length ?? 0;
  const latin = text.match(LATIN_WORD)?.length ?? 0;

  const rawZh = cjk;
  const rawEn = latin * 2;
  const total = rawZh + rawEn;

  if (total === 0) return { zh: 0.5, en: 0.5, primary: 'en' };

  const zh = rawZh / total;
  const en = rawEn / total;
  return { zh, en, primary: zh >= en ? 'zh' : 'en' };
}

/** 语言点积再乘一个信任系数，让同档位的引擎也排得出先后。 */
export function scoreProvider(q: LangVector, lang: LangScore, trust: number): number {
  const langDot = q.zh * LEVEL_VALUE[lang.zh] + q.en * LEVEL_VALUE[lang.en];
  const t = Math.min(1, Math.max(0, trust));
  return langDot * (0.6 + 0.4 * t);
}
