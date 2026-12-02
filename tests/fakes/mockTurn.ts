export const TurnKind = {
  text: "text",
  tool: "tool",
} as const;
export type TurnKind = (typeof TurnKind)[keyof typeof TurnKind];

export type ToolInputValue =
  | string
  | readonly ToolInputValue[]
  | { readonly [key: string]: ToolInputValue };

export type ToolInput = Readonly<Record<string, ToolInputValue>>;

export type MockTurn =
  | { readonly kind: typeof TurnKind.text; readonly text: string }
  | {
      readonly kind: typeof TurnKind.tool;
      readonly namespace?: string;
      readonly name: string;
      readonly input: ToolInput;
    };
