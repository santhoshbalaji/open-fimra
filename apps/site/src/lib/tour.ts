import { svgIcon } from "../components/ui/icons";

const root = document.documentElement;
const darkPreference = matchMedia("(prefers-color-scheme: dark)");

const updateFigures = Array.from(document.querySelectorAll<HTMLElement>(".tour-figure"), figure => {
  const still = figure.querySelector<HTMLPictureElement>("[data-tour-still]")!;
  const source = still.querySelector("source")!;
  const video = figure.querySelector("video")!;
  const button = figure.querySelector("button")!;
  const label = button.querySelector<HTMLElement>("[data-clip-label]")!;
  const icon = button.querySelector<HTMLElement>("[data-clip-icon]")!;
  const status = figure.querySelector<HTMLElement>("[role=status]")!;
  let playback: Promise<void> | undefined;
  let clip = video.dataset.src!;
  const playLabel = button.getAttribute("aria-label")!;

  function pause() {
    playback = undefined;
    video.pause();
    label.textContent = "Play clip";
    icon.replaceChildren(svgIcon("play"));
    button.setAttribute("aria-label", playLabel);
  }

  button.hidden = false;
  button.addEventListener("click", async () => {
    if (playback) {
      pause();
      return;
    }
    video.src ||= clip;
    const pending = video.play();
    playback = pending;
    try {
      await pending;
      if (playback !== pending) return;
      video.hidden = false;
      label.textContent = "Pause clip";
      icon.replaceChildren(svgIcon("pause"));
      button.setAttribute("aria-label", playLabel.replace("Play", "Pause"));
    } catch {
      if (playback !== pending) return;
      pause();
      video.hidden = true;
      status.textContent = "The clip could not be played.";
    }
  });
  const visibility = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) still.setAttribute("data-in-view", "");
    else if (playback) pause();
  });
  visibility.observe(figure);

  return (media: string, dark: boolean) => {
    source.media = media;
    const selected = dark ? video.dataset.darkSrc! : video.dataset.src!;
    if (clip !== selected && video.hasAttribute("src")) {
      pause();
      video.hidden = true;
      video.removeAttribute("src");
      video.load();
    }
    clip = selected;
  };
});

function applyTheme() {
  const theme = root.dataset.theme;
  const media = theme === "dark" ? "all" : theme === "light" ? "not all" : darkPreference.media;
  const dark = theme === "dark" || (theme !== "light" && darkPreference.matches);
  for (const update of updateFigures) update(media, dark);
}

applyTheme();
darkPreference.addEventListener("change", applyTheme);
new MutationObserver(applyTheme).observe(root, { attributeFilter: ["data-theme"] });
