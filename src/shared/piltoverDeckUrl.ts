const publicDeckLink = /^https?:\/\/(?:www\.)?piltoverarchive\.com\/decks\/(?:view\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?(?:[?#][^\s]*)?$/i;

export function piltoverDeckId(value: string): string {
  return publicDeckLink.exec(value.trim())?.[1].toLowerCase() ?? "";
}

export function piltoverDeckUrl(id: string): string {
  return `https://piltoverarchive.com/decks/${id.toLowerCase()}`;
}
