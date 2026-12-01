import { it } from "vitest";
import { userEvent } from "vitest/browser";

const style = document.createElement("style");
style.textContent = `.lnk{position:fixed;top:40px;left:40px;display:inline-block;padding:8px;background:rgb(240,240,240);transition:background-color 100ms}.lnk:hover{background:rgb(200,200,255)}`;
document.head.append(style);

(globalThis as any).__WAIT = false;
const link = () => {
  const a = document.createElement("a");
  a.href = "#x";
  a.className = "lnk";
  a.textContent = "Open run page";
  document.body.append(a);
  return a;
};

it("hovers a link and transitions away from it", async () => {
  const a = link();
  await userEvent.hover(a);
  if ((globalThis as any).__WAIT) await Promise.all(document.getAnimations().map((x) => x.finished));
  await document.startViewTransition(() => a.remove()).finished;
  console.log("MIN first done");
});

it("captures a new link that appears under the pointer", async () => {
  const a = link();
  await new Promise((r) => requestAnimationFrame(r));
  console.log("MIN anims " + JSON.stringify(document.getAnimations().map((x) => (x as any).transitionProperty)));
  await document.startViewTransition(() => a.remove()).finished;
  console.log("MIN second done");
});
