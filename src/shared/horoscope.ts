// Daily horoscopes, just for fun: one per star sign per New York business date, the same for everyone with that sign.
// Momentum writes them from the phrase banks below (it doesn't use an astrology service), so they're light-hearted, not predictions.

export const STAR_SIGNS = [
  { id: 'aries', name: 'Aries', dates: 'Mar 21 – Apr 19', symbol: '♈' },
  { id: 'taurus', name: 'Taurus', dates: 'Apr 20 – May 20', symbol: '♉' },
  { id: 'gemini', name: 'Gemini', dates: 'May 21 – Jun 20', symbol: '♊' },
  { id: 'cancer', name: 'Cancer', dates: 'Jun 21 – Jul 22', symbol: '♋' },
  { id: 'leo', name: 'Leo', dates: 'Jul 23 – Aug 22', symbol: '♌' },
  { id: 'virgo', name: 'Virgo', dates: 'Aug 23 – Sep 22', symbol: '♍' },
  { id: 'libra', name: 'Libra', dates: 'Sep 23 – Oct 22', symbol: '♎' },
  { id: 'scorpio', name: 'Scorpio', dates: 'Oct 23 – Nov 21', symbol: '♏' },
  { id: 'sagittarius', name: 'Sagittarius', dates: 'Nov 22 – Dec 21', symbol: '♐' },
  { id: 'capricorn', name: 'Capricorn', dates: 'Dec 22 – Jan 19', symbol: '♑' },
  { id: 'aquarius', name: 'Aquarius', dates: 'Jan 20 – Feb 18', symbol: '♒' },
  { id: 'pisces', name: 'Pisces', dates: 'Feb 19 – Mar 20', symbol: '♓' },
] as const;
export type StarSign = (typeof STAR_SIGNS)[number]['id'];
export const STAR_SIGN_IDS = STAR_SIGNS.map(s => s.id) as readonly StarSign[];

const OPENINGS = [
  'The stars line up behind your to-do list today.',
  'A quiet morning gives way to a busy, rewarding afternoon.',
  'Your energy is magnetic today, and people will want your opinion.',
  'Today rewards patience more than speed.',
  'A small win early on sets the tone for the whole day.',
  'Something you planned weeks ago finally clicks into place.',
  'Your instincts are sharp today, so trust the first answer that comes to you.',
  'The planets favour clear conversations today.',
  'A fresh idea arrives when you least expect it, maybe over coffee.',
  'You may feel pulled in a few directions, but the important one will stand out.',
  'Today has a lucky streak hidden in the details.',
  'Your calm is your superpower today.',
  'An old contact may resurface with good news.',
  'Momentum is on your side: what you start today keeps rolling.',
  'The moon is in a generous mood, and so are the people around you.',
  'Expect a pleasant surprise in your inbox.',
  'Today is made for finishing things, not starting them.',
  'Your creativity is running high, so put it to work.',
  'A teammate needs your help today, and it will pay you back.',
  'The universe is nudging you to tidy up one loose end.',
] as const;

const MIDDLES = [
  'Say yes to the meeting you were going to skip.',
  'Write the email you have been putting off; it is easier than you think.',
  'Give someone a compliment they will remember.',
  'Take five minutes to plan before you dive in.',
  'Ask the question everyone else is wondering about.',
  'Protect an hour of focus time and guard it fiercely.',
  'A short walk will untangle a tricky problem.',
  'Share the credit generously and watch what comes back.',
  'Follow up once more; persistence is in your stars.',
  'Let go of perfect and go for done.',
  'Your best idea today comes from listening, not talking.',
  'Clear one thing off your desk before lunch.',
  'Celebrate a teammate’s win out loud.',
  'Say no to one thing so you can say a big yes to another.',
  'Check the small print; a detail matters today.',
  'Send the message in Momentum instead of waiting for the perfect moment.',
] as const;

const COLOURS = ['blush pink', 'deep violet', 'gold', 'emerald', 'navy', 'coral', 'silver', 'lavender', 'ivory', 'rose gold', 'teal', 'plum'] as const;

/** A small, stable hash so each sign and date always gets the same horoscope. */
function seed(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function horoscopeFor(sign: StarSign, businessDate: string) {
  const s = seed(`${sign}|${businessDate}`);
  return {
    text: `${OPENINGS[s % OPENINGS.length]} ${MIDDLES[(s >>> 8) % MIDDLES.length]}`,
    luckyNumber: ((s >>> 16) % 99) + 1,
    luckyColour: COLOURS[(s >>> 4) % COLOURS.length],
  };
}

