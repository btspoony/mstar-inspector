/**
 * The total height a chart paints: its HTML legend row plus the plot. Charts
 * derive their plot height from it, and the page's cold skeletons reserve the
 * same 190px so the first frame already owns the content's space.
 */
export const CHART_FRAME_HEIGHT = 190;
