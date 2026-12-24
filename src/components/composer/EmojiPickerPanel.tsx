import EmojiPicker, { type EmojiClickData, Theme, EmojiStyle } from "emoji-picker-react";

/** Loaded lazily by the composer; keeps emoji-picker-react out of startup. */
export default function EmojiPickerPanel({
  onEmojiClick,
}: {
  onEmojiClick: (data: EmojiClickData) => void;
}) {
  return (
    <EmojiPicker
      onEmojiClick={onEmojiClick}
      theme={Theme.AUTO}
      emojiStyle={EmojiStyle.GOOGLE}
      lazyLoadEmojis
      height={380}
      width={320}
      searchPlaceholder="Search emoji…"
    />
  );
}
