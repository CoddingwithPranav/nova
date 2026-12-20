import { describe, expect, it } from 'vitest';
import { storedHoldsTurn } from './nova.js';
describe('storedHoldsTurn', () => {
  const stored = [
    { role: 'user', content: 'What is the weather?' },
    { role: 'assistant', content: '' },
    { role: 'tool', content: '{"ok":true}' },
    { role: 'assistant', content: 'It is 22 degrees.' },
  ];

  it('holds a turn once its question and an answer after it are stored', () => {
    expect(storedHoldsTurn(stored, { user: 'What is the weather?', text: 'Checking. It is 22 degrees.' })).toBe(true);
  });

  // The refetch that lands before the server wrote the reply.
  it('does not hold it while only the question is stored', () => {
    expect(storedHoldsTurn(stored.slice(0, 1), { user: 'What is the weather?', text: 'It is 22 degrees.' })).toBe(false);
  });

  it('does not hold it when the stored question is an earlier one', () => {
    expect(storedHoldsTurn(stored, { user: 'And tomorrow?', text: 'Rain.' })).toBe(false);
  });

  it('holds a stopped turn that said nothing once its question is stored', () => {
    expect(storedHoldsTurn(stored.slice(0, 1), { user: 'What is the weather?', text: '' })).toBe(true);
  });

  it('holds a follow-up once its last answer is stored', () => {
    const report = [...stored, { role: 'assistant', content: 'The render finished.' }];
    expect(storedHoldsTurn(report, { user: '', text: 'The render finished.', followUp: true })).toBe(true);
    expect(storedHoldsTurn(stored, { user: '', text: 'The render finished.', followUp: true })).toBe(false);
  });
});
