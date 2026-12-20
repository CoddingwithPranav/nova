import { authBaseOf, candidateBases, normalizeServer, originOf, voiceUrlOf } from './server';

describe('server addresses', () => {
  it('assumes https for a hostname and http for a LAN address', () => {
    expect(normalizeServer('nova.example.com/')).toBe('https://nova.example.com');
    expect(normalizeServer('192.168.1.5:3001')).toBe('http://192.168.1.5:3001');
    expect(normalizeServer('10.0.2.2:3001')).toBe('http://10.0.2.2:3001');
    expect(normalizeServer(' http://host:3001// ')).toBe('http://host:3001');
    expect(normalizeServer('')).toBe('');
  });

  it('derives auth from the origin, whatever the API prefix', () => {
    expect(authBaseOf('https://nova.example.com/api')).toBe('https://nova.example.com/api/auth');
    expect(authBaseOf('http://192.168.1.5:3001')).toBe('http://192.168.1.5:3001/api/auth');
    expect(originOf('https://h/api')).toBe('https://h');
  });

  it('puts the voice socket beside the API', () => {
    expect(voiceUrlOf('https://nova.example.com/api')).toBe('wss://nova.example.com/api/nova/voice');
    expect(voiceUrlOf('http://10.0.2.2:3001')).toBe('ws://10.0.2.2:3001/nova/voice');
  });

  it('tries the /api prefix first for a bare host', () => {
    expect(candidateBases('nova.example.com')).toEqual(['https://nova.example.com/api', 'https://nova.example.com']);
    expect(candidateBases('https://nova.example.com/api')).toEqual(['https://nova.example.com/api']);
  });
});
