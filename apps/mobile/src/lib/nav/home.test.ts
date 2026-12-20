import { greetingFor, homeWords } from './home';

describe('greetingFor', () => {
  it('follows the phone’s hour', () => {
    expect(greetingFor(new Date(2026, 9, 16, 3))).toBe('Good night');
    expect(greetingFor(new Date(2026, 9, 16, 9))).toBe('Good morning');
    expect(greetingFor(new Date(2026, 9, 16, 14))).toBe('Good afternoon');
    expect(greetingFor(new Date(2026, 9, 16, 21))).toBe('Good evening');
  });
});

describe('homeWords', () => {
  const evening = new Date(2026, 9, 16, 21);

  it('greets by first name and asks, with voice off', () => {
    expect(homeWords({ voiceOn: false, status: 'idle', name: 'Pranav Mishra', now: evening })).toEqual({
      subtitle: 'Good evening, Pranav',
      heading: 'How can I help\nyou today?',
    });
    expect(homeWords({ voiceOn: false, status: 'idle', name: undefined, now: evening }).subtitle).toBe('Good evening');
  });

  it('says what voice is doing while it is on, never “listening” when nothing is', () => {
    expect(homeWords({ voiceOn: true, status: 'listening', name: 'Pranav', now: evening }).heading).toBe('I’m listening.');
    expect(homeWords({ voiceOn: true, status: 'thinking', name: 'Pranav', now: evening }).heading).toBe('Thinking it through…');
    expect(homeWords({ voiceOn: true, status: 'speaking', name: 'Pranav', now: evening }).heading).toBe('Speaking…');
    expect(homeWords({ voiceOn: true, status: 'offline', name: 'Pranav', now: evening }).heading).toBe('Voice is offline.');
    expect(homeWords({ voiceOn: true, status: 'idle', name: 'Pranav', now: evening }).heading).not.toMatch(/listening/i);
  });
});
