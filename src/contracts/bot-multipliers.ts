type BotMultiplierBot = {
  botId: string;
  name: string;
  workspaceId: string;
};

type BotMultiplierGroup = {
  multiplier: number;
  count: number;
  bots: BotMultiplierBot[];
};

export type BotMultipliersReport = {
  groups: BotMultiplierGroup[];
};
