type Globe = Awaited<ReturnType<typeof import("./satellite-scene.mjs").createGlobe>>;
const passDuration = 10_000;

export function setupSatellitePass(root: HTMLElement) {
  const controls = root.querySelector<HTMLElement>("[data-pass-controls]")!;
  const play = root.querySelector<HTMLButtonElement>("[data-pass-play]")!;
  const stop = root.querySelector<HTMLButtonElement>("[data-pass-stop]")!;
  const status = root.querySelector<HTMLElement>("[data-pass-status]")!;
  const poster = root.querySelector<HTMLElement>("[data-pass-poster]")!;
  const live = root.querySelector<HTMLElement>("[data-pass-live]")!;
  const steps = root.querySelector<HTMLDetailsElement>("[data-pass-steps]")!;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const systemTheme = matchMedia("(prefers-color-scheme: dark)");

  let globe: Globe | undefined;
  let pending: AbortController | undefined;
  let elapsed = 0;
  let started: number | undefined;
  let frame = 0;

  function resize() {
    if (!globe || live.clientWidth === 0) return;
    globe.resize(live.clientWidth, live.clientHeight);
    globe.draw(elapsed / passDuration);
  }

  function pause(message: string) {
    if (started !== undefined) elapsed = Math.min(performance.now() - started, passDuration);
    cancelAnimationFrame(frame);
    started = undefined;
    delete root.dataset.playing;
    play.textContent = elapsed === passDuration ? "Replay pass" : "Resume pass";
    status.textContent = message;
  }

  function reset(message = "") {
    cancelAnimationFrame(frame);
    pending?.abort();
    pending = undefined;
    globe?.dispose();
    globe = undefined;
    elapsed = 0;
    started = undefined;
    delete root.dataset.playing;
    live.hidden = true;
    poster.hidden = false;
    play.textContent = "Play pass";
    play.removeAttribute("aria-busy");
    stop.disabled = true;
    status.textContent = message;
  }

  function tick(now: number) {
    if (!globe || started === undefined) return;
    elapsed = Math.min(Math.max(0, now - started), passDuration);
    globe.draw(elapsed / passDuration);
    if (elapsed === passDuration) pause("Pass complete. A possible fire appears within the swath.");
    else frame = requestAnimationFrame(tick);
  }

  function start() {
    if (elapsed === passDuration) elapsed = 0;
    started = performance.now() - elapsed;
    root.dataset.playing = "";
    play.textContent = "Pause pass";
    status.textContent = "Pass playing.";
    frame = requestAnimationFrame(tick);
  }

  play.addEventListener("click", async () => {
    if (reduced.matches || pending) return;
    if (started !== undefined) {
      pause("Pass paused.");
      return;
    }
    if (globe) {
      start();
      return;
    }
    const request = new AbortController();
    pending = request;
    stop.disabled = false;
    play.textContent = "Loading pass…";
    play.setAttribute("aria-busy", "true");
    status.textContent = "Loading the satellite scene.";
    try {
      const { createGlobe, globeColours } = await import("./satellite-scene.mjs");
      if (request.signal.aborted) return;
      const dark = getComputedStyle(document.documentElement).colorScheme === "dark";
      const scene = await createGlobe({
        textureUrl: root.dataset[dark ? "dark" : "light"]!,
        dark,
        colours: globeColours(root),
        signal: request.signal,
      });
      if (request.signal.aborted) {
        scene.dispose();
        return;
      }
      pending = undefined;
      globe = scene;
      scene.canvas.addEventListener("webglcontextlost", () => {
        if (globe === scene) showFallback();
      }, { once: true });
      live.append(scene.canvas);
      live.hidden = false;
      poster.hidden = true;
      play.removeAttribute("aria-busy");
      resize();
      start();
    } catch {
      if (!request.signal.aborted) showFallback();
    }
  });

  function showFallback() {
    reset("The 3D pass is unavailable. The still frames show each step of the pass.");
    steps.open = true;
  }

  stop.addEventListener("click", () => {
    play.focus();
    reset("Pass stopped. The still is shown.");
  });

  function syncMotion() {
    if (reduced.matches) {
      const moveFocus = controls.contains(document.activeElement);
      reset();
      steps.open = true;
      if (moveFocus) steps.querySelector("summary")?.focus();
    }
    controls.hidden = reduced.matches;
  }

  function syncTheme() {
    if (!globe && !pending) return;
    if (document.activeElement === stop) play.focus();
    reset("Theme changed. Play to start the pass in this theme.");
  }

  syncMotion();
  reduced.addEventListener("change", syncMotion);
  systemTheme.addEventListener("change", () => {
    if (!document.documentElement.dataset.theme) syncTheme();
  });
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  new ResizeObserver(resize).observe(live);
  addEventListener("pagehide", () => reset());
}
