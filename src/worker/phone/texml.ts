/** The call instructions Telnyx (TeXML) and Twilio (TwiML) follow; the two are nearly the same. Ported from the momentum-phone reference, src/texml.js. */
export type Carrier = 'telnyx' | 'twilio';

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const wrap = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${inner}</Response>`;

export function dialAgent(o: { sipUri: string; ringSeconds: number; actionUrl: string; legStatusUrl: string; displayName?: string }) {
  return wrap(
    `<Dial timeout="${o.ringSeconds}" action="${esc(o.actionUrl)}" method="POST" answerOnBridge="true"` +
      (o.displayName ? ` fromDisplayName="${esc(o.displayName.slice(0, 128))}"` : '') +
      `><Sip statusCallback="${esc(o.legStatusUrl)}" statusCallbackEvent="initiated ringing answered completed" statusCallbackMethod="POST">${esc(o.sipUri)}</Sip></Dial>`,
  );
}

export function voicemail(o: { greeting: string; greetingAudioUrl?: string; actionUrl: string; recordingUrl: string; transcriptUrl: string; carrier?: Carrier }) {
  const intro = o.greetingAudioUrl ? `<Play>${esc(o.greetingAudioUrl)}</Play>` : `<Say voice="Polly.Joanna-Neural">${esc(o.greeting)}</Say>`;
  return wrap(
    intro +
      `<Record action="${esc(o.actionUrl)}" method="POST" maxLength="180" timeout="6" playBeep="true" finishOnKey="#"` +
      ` recordingStatusCallback="${esc(o.recordingUrl)}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"` +
      (o.carrier === 'twilio' ? ` transcribe="true" transcribeCallback="${esc(o.transcriptUrl)}"/>` : ` transcription="true" transcriptionCallback="${esc(o.transcriptUrl)}"/>`),
  );
}

export const aiAgent = (assistantId: string) => wrap(`<Connect><AIAssistant id="${esc(assistantId)}"></AIAssistant></Connect>`);
export const hangup = () => wrap('<Hangup/>');

/** Twilio: ring a person's cell. When they pick up, `screenUrl` asks them to press 1, so their own voicemail can't take the call. */
export function dialCell(o: { number: string; ringSeconds: number; actionUrl: string; legStatusUrl: string; screenUrl: string }) {
  return wrap(
    `<Dial timeout="${o.ringSeconds}" action="${esc(o.actionUrl)}" method="POST" answerOnBridge="true">` +
      `<Number url="${esc(o.screenUrl)}" method="POST" statusCallback="${esc(o.legStatusUrl)}" statusCallbackEvent="initiated ringing answered completed" statusCallbackMethod="POST">${esc(o.number)}</Number></Dial>`,
  );
}

/** Played to the staff member who picked up: press 1 to take the call; anything else (or nothing) and the next person rings. */
export function screen(o: { prompt: string; actionUrl: string }) {
  const say = `<Say voice="Polly.Joanna-Neural">${esc(o.prompt)}</Say>`;
  return wrap(`<Gather numDigits="1" timeout="6" action="${esc(o.actionUrl)}" method="POST">${say}<Pause length="1"/>${say}</Gather><Hangup/>`);
}

/** An empty answer: connects the screened staff member to the caller. */
export const connect = () => wrap('');

/** Twilio outgoing call, once the staff member pressed 1: dial the other person from the line's number. */
export function dialOut(o: { callerId: string; number: string; actionUrl: string; legStatusUrl: string }) {
  return wrap(
    `<Say voice="Polly.Joanna-Neural">Connecting.</Say><Dial callerId="${esc(o.callerId)}" timeout="30" action="${esc(o.actionUrl)}" method="POST">` +
      `<Number statusCallback="${esc(o.legStatusUrl)}" statusCallbackEvent="answered completed" statusCallbackMethod="POST">${esc(o.number)}</Number></Dial>`,
  );
}
