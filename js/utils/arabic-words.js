/**
 * Numbers written out in Arabic, for the places a document states a figure
 * twice — once in numerals and once in words, the way contracts and cheques
 * do so that neither can be altered without the other disagreeing.
 *
 * Built for Jordanian dinars, which is what the agency bills and pays in. The
 * counted noun's form follows the number, as Arabic grammar requires:
 *
 *   1          دينار أردني واحد
 *   2          ديناران أردنيان
 *   3 – 10     ثلاثة دنانير أردنية        (and any number ending 03–10)
 *   11 – 99    أحد عشر ديناراً أردنياً     (and any number ending 11–99)
 *   otherwise  مئة دينار أردني              (round hundreds, thousands…)
 *
 * and exactly 200 / 2000 take the construct form ("مئتا دينار", "ألفا دينار")
 * because a dual is shortened when the noun follows it.
 */

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const TEENS = [
  'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر',
  'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'
];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = [
  '', 'مئة', 'مئتان', 'ثلاثمئة', 'أربعمئة', 'خمسمئة', 'ستمئة', 'سبعمئة', 'ثمانمئة', 'تسعمئة'
];

/** 1 – 999. Units come before tens in Arabic: "واحد وعشرون". */
function belowThousand(n) {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const parts = [];
  if (hundreds) parts.push(HUNDREDS[hundreds]);
  if (rest) {
    if (rest < 10) parts.push(ONES[rest]);
    else if (rest < 20) parts.push(TEENS[rest - 10]);
    else {
      const tens = Math.floor(rest / 10);
      const ones = rest % 10;
      parts.push(ones ? `${ONES[ones]} و${TENS[tens]}` : TENS[tens]);
    }
  }
  return parts.join(' و');
}

/**
 * A count of thousands or millions with its noun in the form the count asks
 * for: ألف / ألفان / ثلاثة آلاف / أحد عشر ألفاً / مئة ألف.
 */
function scaled(count, [single, dual, plural, accusative]) {
  if (count === 1) return single;
  if (count === 2) return dual;
  const rest = count % 100;
  if (rest >= 3 && rest <= 10) return `${belowThousand(count)} ${plural}`;
  if (rest >= 11 && rest <= 99) return `${belowThousand(count)} ${accusative}`;
  return `${belowThousand(count)} ${single}`;
}

const THOUSAND = ['ألف', 'ألفان', 'آلاف', 'ألفاً'];
const MILLION = ['مليون', 'مليونان', 'ملايين', 'مليوناً'];

/** A whole number, 0 – 999,999,999, in words. */
export function numberToArabicWords(value) {
  const n = Math.floor(Math.abs(Number(value) || 0));
  if (n === 0) return 'صفر';
  if (n > 999_999_999) return String(n);

  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const rest = n % 1000;

  const parts = [];
  if (millions) parts.push(scaled(millions, MILLION));
  if (thousands) parts.push(scaled(thousands, THOUSAND));
  if (rest) parts.push(belowThousand(rest));
  return parts.join(' و');
}

/** The noun "Jordanian dinar" in the form `count` requires. */
function dinarNoun(count) {
  const rest = count % 100;
  if (rest >= 3 && rest <= 10) return 'دنانير أردنية';
  if (rest >= 11 && rest <= 99) return 'ديناراً أردنياً';
  return 'دينار أردني';
}

/**
 * An amount of Jordanian dinars in words, with piastres (قرش, a hundredth)
 * when there is a fractional part: 290 → "مئتان وتسعون ديناراً أردنياً".
 */
export function dinarsInWords(amount) {
  const value = Math.abs(Number(amount) || 0);
  const dinars = Math.floor(value);
  const piastres = Math.round((value - dinars) * 100);

  let words;
  if (dinars === 0) words = '';
  else if (dinars === 1) words = 'دينار أردني واحد';
  else if (dinars === 2) words = 'ديناران أردنيان';
  else {
    // Whatever immediately precedes the noun goes into construct with it. A
    // dual loses its ن — مئتا دينار, ألفا دينار — and a counted thousand loses
    // its tanween: اثنا عشر ألفَ دينار, where "ألفاً" is only right when more
    // numbers follow it, as in خمسة عشر ألفاً وسبعمئة.
    const number = numberToArabicWords(dinars)
      .replace(/مئتان$/, 'مئتا')
      .replace(/ألفان$/, 'ألفا')
      .replace(/مليونان$/, 'مليونا')
      .replace(/ألفاً$/, 'ألف')
      .replace(/مليوناً$/, 'مليون');
    words = `${number} ${dinarNoun(dinars)}`;
  }

  if (!piastres) return words || 'صفر دينار أردني';

  const piastreWords = piastres === 1 ? 'قرش واحد'
    : piastres === 2 ? 'قرشان'
    : `${numberToArabicWords(piastres)} ${piastres % 100 <= 10 ? 'قروش' : 'قرشاً'}`;
  return words ? `${words} و${piastreWords}` : piastreWords;
}
