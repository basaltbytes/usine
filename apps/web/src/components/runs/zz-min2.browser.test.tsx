import { it } from "vitest";

const style = document.createElement("style");
style.textContent = `.box{display:inline-block;padding:8px;background:rgb(240,240,240);transition:background-color 300ms}.box.on{background:rgb(200,200,255)}`;
document.head.append(style);

it("captures an element during a class-driven color transition", async () => {
  const a = document.createElement("div");
  a.className = "box";
  a.textContent = "Box";
  document.body.append(a);
  await new Promise((r) => requestAnimationFrame(r));
  void getComputedStyle(a).backgroundColor;
  a.classList.add("on");
  void getComputedStyle(a).backgroundColor;
  await new Promise((r) => requestAnimationFrame(r));
  console.log("MIN2 anims " + JSON.stringify(document.getAnimations().map((x) => [(x as any).transitionProperty, x.playState])));
  await document.startViewTransition(() => a.remove()).finished;
  console.log("MIN2 done");
});
