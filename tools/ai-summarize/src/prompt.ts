/**
 * Turning the node's settings into a prompt.
 *
 * Kept pure and separate so the wording can be asserted directly. Prompt text
 * is behaviour: changing "concise" to "brief" changes what every workflow using
 * this node produces, and that deserves a test rather than a diff nobody reads.
 */

export type SummaryLength = 'sentence' | 'short' | 'medium' | 'long';
export type SummaryStyle = 'paragraph' | 'bullets' | 'key-points' | 'executive' | 'eli5';

const LENGTH_INSTRUCTION: Record<SummaryLength, string> = {
  sentence: 'Write exactly one sentence.',
  short: 'Write two or three sentences.',
  medium: 'Write one paragraph of about five sentences.',
  long: 'Write two or three paragraphs.',
};

const STYLE_INSTRUCTION: Record<SummaryStyle, string> = {
  paragraph: 'Write flowing prose.',
  bullets: 'Write a bulleted list, one point per line, each starting with "- ".',
  'key-points': 'Write the key points as a numbered list, most important first.',
  executive: 'Write for someone deciding what to do about this. Lead with the conclusion.',
  eli5: 'Explain it simply, as if to someone new to the subject, without jargon.',
};

export function buildSystemPrompt(options: {
  length: SummaryLength;
  style: SummaryStyle;
  language?: string | undefined;
  focus?: string | undefined;
}): string {
  const parts = [
    'You summarise text accurately.',
    LENGTH_INSTRUCTION[options.length],
    STYLE_INSTRUCTION[options.style],
  ];

  if (options.focus?.trim()) {
    parts.push(`Focus on: ${options.focus.trim()}.`);
  }
  if (options.language?.trim()) {
    parts.push(`Write the summary in ${options.language.trim()}, whatever language the source is in.`);
  }

  parts.push(
    // Without this, models routinely open with "Here is a summary of the text
    // you provided", which is noise in every downstream node that binds to it.
    'Return only the summary itself, with no preamble, no title, and no closing remark.',
    // The most important line here. A summariser that fills gaps is worse than
    // one that reports them, because the invention is invisible downstream.
    'Use only what the text says. If the text is empty or unintelligible, say so plainly instead of inventing content.',
  );

  return parts.join(' ');
}

export function buildUserPrompt(text: string, trimmed: boolean): string {
  const notice = trimmed
    ? '\n\n[The text above was truncated to fit the model\'s context. Summarise only what is present.]'
    : '';
  return `Summarise the following text.\n\n---\n${text}\n---${notice}`;
}
