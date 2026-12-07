export interface DinnerRecipeLocalSettings {
  recipeBaseUrl: string;
  timeZone: string;
  obsidianVaultName: string;
  recipesFolderName: string;
}

export interface DinnerRecipeUrlInfo {
  date: string;
  weekStartDate: string;
  weekday: number;
  weekdayJa: string;
  isWeekday: boolean;
  url: string;
}

export interface DinnerRecipeIngredient {
  name: string;
  amount: string;
  group?: string;
  isHomeSeasoning: boolean;
}

export interface DinnerRecipeDish {
  label: string;
  name: string;
  ingredients: DinnerRecipeIngredient[];
  steps: string[];
}

export interface DinnerRecipeNutrient {
  label: string;
  value: string;
}

export interface ParsedDinnerRecipe {
  courseName: string;
  cookingTime: string | null;
  expireDate: string | null;
  dishes: DinnerRecipeDish[];
  preparations: string[];
  cookingOrder: string[];
  nutrients: DinnerRecipeNutrient[];
}

export interface RunDinnerRecipeLocalResult {
  sent: boolean;
  skippedReason: "weekend" | null;
  date: string;
  weekStartDate: string;
  url: string | null;
  message: string | null;
  savedNoteKey: string | null;
  recipeSaveError: string | null;
}
