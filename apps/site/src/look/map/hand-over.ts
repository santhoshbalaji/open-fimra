/** Give a drawn tile to the map. Safari loses the clear parts of a picture that is moved out of its canvas, so a copy goes to the map. */
export const handOver = (canvas: OffscreenCanvas) => createImageBitmap(canvas);
