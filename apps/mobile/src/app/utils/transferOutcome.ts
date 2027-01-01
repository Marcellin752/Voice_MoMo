/**
 * Aucun SMS MTN reçu : on ne sait pas si l'argent est parti (T-031).
 * Ne jamais dire « réussi », ni « pas envoyé », ni proposer de réessayer.
 */
export function unknownOutcome() {
  return {
    success: false,
    timeout: true,
    message:
      "Je n'ai pas reçu de confirmation de MTN. Je ne sais pas si l'argent est parti. Vérifiez votre solde avant de recommencer.",
  };
}
