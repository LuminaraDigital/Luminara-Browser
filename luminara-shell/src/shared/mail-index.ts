import { conversations, type Mailbox, type Message } from "./mail";

// Keep message boundaries so a match can never straddle two replies.
export function indexMail(box: Mailbox | null, now: number) {
  const rows = box ? conversations(box, now) : [];
  const text = new Map<Message, string>();
  function normalized(message: Message) {
    let cached = text.get(message);
    if (cached === undefined) {
      cached = [message.subject, message.text, message.from, ...message.to].join(" ").toLowerCase();
      text.set(message, cached);
    }
    return cached;
  }
  return {
    rows,
    search(filter: string, query: string) {
      const q = query.toLowerCase().trim();
      if (!q && filter === "All") return rows;
      return rows.filter(
        (row) =>
          (filter === "All" || row.status === filter) &&
          (!q || row.messages.some((message) => normalized(message).includes(q))),
      );
    },
  };
}
