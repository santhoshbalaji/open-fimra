const ist = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short", hourCycle: "h23",
});

export const snapshotLabel = (date: string) => ist.format(new Date(date)) + " IST";
