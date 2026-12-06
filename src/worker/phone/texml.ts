/** The TeXML (XML call instructions) Telnyx follows. Ported from the momentum-phone reference, src/texml.js. */

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const wrap = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${inner}</Response>`;

export function dialAgent(o: { sipUri: string; ringSeconds: number; actionUrl: string; legStatusUrl: string; displayName?: string }) {
  return wrap(
    `<Dial timeout="${o.ringSeconds}" action="${esc(o.actionUrl)}" method="POST" answerOnBridge="true"` +
      (o.displayName ? ` fromDisplayName="${esc(o.displayName.slice(0, 128))}"` : '') +
      `><Sip statusCallback="${esc(o.legStatusUrl)}" statusCallbackEvent="initiated ringing answered completed" statusCallbackMethod="POST">${esc(o.sipUri)}</Sip></Dial>`,
  );
}

export function voicemail(o: { greeting: string; greetingAudioUrl?: string; actionUrl: string; recordingUrl: string; transcriptUrl: string }) {
  const intro = o.greetingAudioUrl ? `<Play>${esc(o.greetingAudioUrl)}</Play>` : `<Say voice="Polly.Joanna-Neural">${esc(o.greeting)}</Say>`;
  return wrap(
    intro +
      `<Record action="${esc(o.actionUrl)}" method="POST" maxLength="180" timeout="6" playBeep="true" finishOnKey="#"` +
      ` recordingStatusCallback="${esc(o.recordingUrl)}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"` +
      ` transcription="true" transcriptionCallback="${esc(o.transcriptUrl)}"/>`,
  );
}

export const aiAgent = (assistantId: string) => wrap(`<Connect><AIAssistant id="${esc(assistantId)}"></AIAssistant></Connect>`);
export const hangup = () => wrap('<Hangup/>');
