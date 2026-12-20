import { describe, expect, it } from 'vitest';
import type { ProductDocument } from '@homelab/shared';
import { documentFrom, normaliseBlock, outlineFrom, problemFrom, problemScore } from './common.js';
import { parseProblems } from './problems.js';
import { renderDocument, tablesAsCsv, DEFAULT_PRINT, inline } from './print.js';
import { parseReview, ruleIssues, scoreWith } from './quality.js';
import { issuesFrom, partsToFix } from './improve.js';
import { parseListing } from './package.js';
import { parsePromo, renderPromoCard } from './promo.js';
import { templateOutline } from './template.js';

const document: ProductDocument = {
  title: 'Calm Money Workbook',
  subtitle: 'Seven days to a budget you keep',
  author: 'Pranav',
  format: 'workbook',
  language: 'English',
  introduction: 'Welcome.\n\nUse one part a day.',
  closing: 'Keep going.',
  sections: [
    {
      heading: 'Where the money goes',
      intro: 'Look before you plan.',
      blocks: [
        { type: 'text', text: 'Track **every** spend for three days.' },
        { type: 'exercise', title: 'Your turn', text: 'List your five biggest costs.', lines: 5 },
        { type: 'tracker', title: 'Spending log', columns: ['Date', 'Item', 'Amount'], lines: 7 },
      ],
    },
    {
      heading: 'Needs and wants',
      intro: 'Sort it.',
      blocks: [
        { type: 'checklist', items: ['Rent', 'Food'] },
        { type: 'table', title: 'Example', columns: ['Need', 'Cost'], rows: [['Rent', '800'], ['Food, fresh', '300']] },
      ],
    },
  ],
};

describe('reading upstream values', () => {
  it('reads a problem from prose, from the finder output, and from a JSON string', () => {
    expect(problemFrom('Parents run out of meal ideas. Every week.')!.title).toBe('Parents run out of meal ideas');
    const finder = { top: { title: 'No time to plan', problem: 'Weeknights are chaos', severity: 5, willingnessToPay: 4 } };
    expect(problemFrom(finder)!.title).toBe('No time to plan');
    expect(problemFrom(JSON.stringify({ problems: [finder.top] }))!.severity).toBe(5);
  });

  it('reads an outline wrapped as the node output and refuses one with no sections', () => {
    expect(outlineFrom({ outline: { title: 'X', sections: [{ heading: 'A' }] } })!.sections).toHaveLength(1);
    expect(outlineFrom({ title: 'X', sections: [] })).toBeNull();
  });

  it('keeps a block only when it would draw something, and reads aliases', () => {
    expect(normaliseBlock({ type: 'paragraph', text: 'hi' })).toEqual({ type: 'text', text: 'hi' });
    expect(normaliseBlock({ type: 'list', items: [] })).toBeNull();
    expect(normaliseBlock({ type: 'tracker', columns: ['A'] })!.lines).toBe(10);
    expect(normaliseBlock({ type: 'banner', text: 'x' })).toBeNull();
    expect(documentFrom({ document })!.sections).toHaveLength(2);
  });

  it('scores pain and payment over evidence', () => {
    expect(problemScore(5, 5, 4)).toBe(100);
    expect(problemScore(1, 1, 0)).toBe(0);
    expect(problemScore(5, 5, 0)).toBeGreaterThan(problemScore(2, 2, 4));
  });
});

describe('parseProblems', () => {
  it('reads the list, drops duplicates, ranks by score, keeps only real links', () => {
    const reply = `Here you go:
{"researched": ["Reddit r/budget"], "problems": [
 {"title": "Budgets never stick", "problem": "They quit by week two", "severity": 3, "willingnessToPay": 3, "sources": ["https://reddit.com/x", "a forum"]},
 {"title": "Surprise bills", "problem": "Annual costs ambush them", "severity": 5, "willingnessToPay": 5, "evidence": ["I forgot car insurance again"]},
 {"title": "budgets never stick", "problem": "dup"}
]}`;
    const parsed = parseProblems(reply);
    expect(parsed.problems.map((problem) => problem.title)).toEqual(['Surprise bills', 'Budgets never stick']);
    expect(parsed.problems[1]!.sources).toEqual(['https://reddit.com/x']);
    expect(parsed.researched).toEqual(['Reddit r/budget']);
  });
});

describe('renderDocument', () => {
  it('escapes model text and draws every block kind', () => {
    const html = renderDocument({ ...document, title: '<script>x</script>' });
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<strong>every</strong>');
    expect(html.match(/class="line"/g)!.length).toBe(5);
    expect(html).toContain('class="box"');
    expect(html).toContain('size:A4');
  });

  it('follows the page size and leaves web fonts out when asked', () => {
    const html = renderDocument(document, { ...DEFAULT_PRINT, pageSize: 'A5', webFonts: false });
    expect(html).toContain('size:A5');
    expect(html).not.toContain('fonts.googleapis.com');
  });

  it('never turns an asterisk inside a word into italics', () => {
    expect(inline('2*3*4')).not.toContain('<em>');
  });

  it('exports tables with their rows and trackers as empty rows, quoting commas', () => {
    const csv = tablesAsCsv(document);
    expect(csv.map((table) => table.name)).toEqual(['Spending log', 'Example']);
    expect(csv[0]!.csv.split('\r\n').filter(Boolean)).toHaveLength(8);
    expect(csv[1]!.csv).toContain('"Food, fresh",300');
  });
});

describe('quality', () => {
  it('finds nothing wrong with a complete workbook', () => {
    expect(ruleIssues(document, null).filter((issue) => issue.severity !== 'minor')).toEqual([]);
  });

  it('fails a workbook with nothing to fill in, and a part the outline promised', () => {
    const empty: ProductDocument = { ...document, sections: [{ heading: 'Only reading', intro: '', blocks: [{ type: 'text', text: 'a' }, { type: 'list', items: ['b'] }] }] };
    const outline = outlineFrom({ title: 'X', sections: [{ heading: 'Only reading' }, { heading: 'Emergency fund' }] });
    const issues = ruleIssues(empty, outline);
    expect(issues.some((issue) => issue.severity === 'critical' && issue.area === 'usefulness')).toBe(true);
    expect(issues.some((issue) => issue.where === 'Emergency fund')).toBe(true);
  });

  it('catches placeholder text', () => {
    const lazy: ProductDocument = { ...document, sections: [{ ...document.sections[0]!, intro: '[Insert story here]' }] };
    expect(ruleIssues(lazy, null).some((issue) => issue.area === 'accuracy')).toBe(true);
  });

  it('takes the rules off the model score', () => {
    expect(scoreWith(90, [{ severity: 'critical', area: '', where: '', problem: '', fix: '' }])).toBe(65);
    expect(scoreWith(10, [{ severity: 'critical', area: '', where: '', problem: '', fix: '' }])).toBe(0);
  });

  it('reads a review and clamps what it can', () => {
    const review = parseReview('{"score": "82", "verdict": "Good.", "strengths": ["clear"], "issues": [{"severity": "Major", "where": "Part 2", "problem": "Thin", "fix": "Add examples"}, {"problem": ""}], "checks": {"clarity": 14}}');
    expect(review).toMatchObject({ score: 82, issues: [{ severity: 'major', where: 'Part 2' }], checks: { clarity: 10 } });
  });
});

describe('improve', () => {
  it('reads issues from the checker output or a plain comment', () => {
    expect(issuesFrom({ issues: [{ problem: 'a', severity: 'major' }] })).toHaveLength(1);
    expect(issuesFrom('Make it shorter')[0]!.problem).toBe('Make it shorter');
  });

  it('fixes the named parts first and at most the limit', () => {
    const issues = [
      { severity: 'critical', where: 'Needs and wants', problem: 'x', fix: '' },
      { severity: 'minor', where: 'nowhere in particular', problem: 'y', fix: '' },
    ];
    expect(partsToFix(document, issues, '', 1)).toEqual([1]);
    expect(partsToFix(document, [], 'shorter please', 5)).toEqual([0, 1]);
  });
});

describe('parseListing', () => {
  it('keeps Etsy inside its tag limits and falls back to the main copy for a missing storefront', () => {
    const tags = Array.from({ length: 16 }, (_, index) => `tag${index}`).concat(['a tag that is far too long for etsy']);
    const listing = parseListing(
      JSON.stringify({ title: 'Calm Money', description: 'A workbook.', bullets: ['x'], tags, storefronts: [{ storefront: 'etsy', title: 'E'.repeat(200), description: 'd', tags }] }),
      ['etsy', 'gumroad'],
      9,
    )!;
    const etsy = listing.storefronts.find((store) => store.storefront === 'etsy')!;
    expect(etsy.title).toHaveLength(140);
    expect(etsy.tags).toHaveLength(13);
    expect(etsy.tags.every((tag) => tag.length <= 20)).toBe(true);
    expect(listing.storefronts.find((store) => store.storefront === 'gumroad')!.title).toBe('Calm Money');
    expect(listing.priceTiers).toEqual([{ name: 'Standard', priceUsd: 9, includes: 'Everything' }]);
  });
});

describe('promo', () => {
  it('gives every requested format a design and every platform its own post', () => {
    const parsed = parsePromo(
      '{"designs": [{"format": "thumbnail", "headline": "Budget in *7 days*"}, {"format": "pin", "headline": "Pin it"}], "posts": [{"platform": "YouTube", "title": "t", "caption": "c", "tags": ["a"]}, {"platform": "instagram", "caption": "c", "hashtags": ["budget", "#money"]}, {"platform": "myspace", "caption": "no"}]}',
      ['thumbnail', 'pin', 'story'],
      ['youtube', 'instagram'],
    )!;
    expect(parsed.designs.map((design) => design.format)).toEqual(['thumbnail', 'pin', 'story']);
    expect(parsed.posts.get('instagram')!.hashtags).toEqual(['#budget', '#money']);
    expect(parsed.posts.has('youtube')).toBe(true);
  });

  it('draws the card at its exact size and escapes the headline', () => {
    const html = renderPromoCard({ format: 'story', headline: 'Save <b>*more*</b>', subline: '', badge: 'NEW', cta: 'Get it' }, { width: 1080, height: 1920 }, { theme: 'bold', fonts: 'friendly' });
    expect(html).toContain('width:1080px;height:1920px');
    expect(html).toContain('&lt;b&gt;<em>more</em>&lt;/b&gt;');
  });
});

describe('templateOutline', () => {
  it('makes one page per request, titled by the model later', () => {
    const outline = templateOutline('habit', 'morning routine', 3, 'English');
    expect(outline.sections).toHaveLength(3);
    expect(outline.sections[0]!.heading).toBe('Page 1');
    expect(outline.format).toBe('template-pack');
  });
});
