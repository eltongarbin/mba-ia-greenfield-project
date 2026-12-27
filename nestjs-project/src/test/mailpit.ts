const mailpitUrl = `http://${process.env.MAIL_HOST ?? 'mailpit'}:8025`;

export interface MailpitAddress {
  Address: string;
  Name: string;
}

export interface MailpitMessageSummary {
  ID: string;
  To: MailpitAddress[];
  From: MailpitAddress;
  Subject: string;
}

export interface MailpitMessageDetail extends MailpitMessageSummary {
  HTML: string;
  Text: string;
}

export async function getMailpitMessages(): Promise<MailpitMessageSummary[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/messages`);
  const payload: unknown = await res.json();
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('messages' in payload) ||
    !Array.isArray(payload.messages)
  ) {
    return [];
  }

  return payload.messages as MailpitMessageSummary[];
}

export async function getMailpitMessage(
  id: string,
): Promise<MailpitMessageDetail> {
  const res = await fetch(`${mailpitUrl}/api/v1/message/${id}`);
  const payload: unknown = await res.json();
  return payload as MailpitMessageDetail;
}

export async function clearMailpitMessages(): Promise<void> {
  await fetch(`${mailpitUrl}/api/v1/messages`, { method: 'DELETE' });
}
