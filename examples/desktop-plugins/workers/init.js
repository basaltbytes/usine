import { commands, data, definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

/** @param {import("@usine/desktop").Worker} worker */
const state = ({ paused, used, capacity }) => {
  if (paused) return ui.pill("Paused", { tone: "waiting" });
  if (used >= capacity) return ui.pill("Full", { tone: "attention" });
  return ui.pill("Available", { tone: "good" });
};

/** @param {import("@usine/desktop").Worker} worker */
const slots = ({ used, capacity }) =>
  ui.row({ align: "center", gap: 8 }, [
    ui.meter({ value: used, max: capacity, label: `${used} of ${capacity} slots` }),
    ui.text(`${used} / ${capacity}`),
  ]);

const workers = () => {
  const overview = data.overview();
  if (!overview) return null;
  if (overview.workers.length === 0) return ui.empty("No workers");
  return ui.table({
    columns: [
      { title: "Worker", grow: 1, w: 160 },
      { title: "Slots", w: 216 },
      { title: "State", w: 96 },
      { title: "Last preflight", w: 104 },
    ],
    rows: overview.workers.map((worker) => ({
      cells: [
        worker.name,
        slots(worker),
        state(worker),
        worker.preflightAt ? ui.relativeTime(worker.preflightAt) : "None",
      ],
      onPress: () => commands.run("worker.open", worker.name),
    })),
  });
};

export default definePlugin({
  slots: {
    overview: { card: workers },
  },
  pages: { all: workers },
});
