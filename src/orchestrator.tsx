import { useState } from 'react';
import { Send } from 'lucide-react';

export type Delivery = 'pending' | 'sending' | 'answered' | 'failed';

export function OrchestratorComposer({ id }: { id: string }) {
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function send() {
    if (!message.trim() || sending) return;
    setSending(true);
    setError('');
    try {
      await window.arsenal.sendPrompt(id, message);
      setMessage('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  }

  return <form className="orchestrator-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
    <textarea aria-label="Mensagem ao orquestrador" placeholder="Mensagem ao orquestrador" rows={1} value={message}
      maxLength={10000} readOnly={sending} onChange={event => setMessage(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void send();
        }
      }}/>
    <button type="submit" className="context-action" disabled={sending || !message.trim()}><Send size={14}/> Enviar</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}
