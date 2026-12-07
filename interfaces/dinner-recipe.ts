export interface DinnerRecipeLocalSettings {
  recipeBaseUrl: string;
  timeZone: string;
}

export interface DinnerRecipeUrlInfo {
  date: string;
  weekStartDate: string;
  weekday: number;
  weekdayJa: string;
  isWeekday: boolean;
  url: string;
}

export interface RunDinnerRecipeLocalResult {
  sent: boolean;
  skippedReason: "weekend" | null;
  date: string;
  weekStartDate: string;
  url: string | null;
  message: string | null;
}
