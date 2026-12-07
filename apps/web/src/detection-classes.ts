export const classes = {
  inside: 'Inside tree cover', near_edge: 'Near the edge of tree cover',
  outside: 'Outside tree cover', fixed_heat_source: 'Suspected fixed heat source'
};
export type ForestClass = keyof typeof classes;
