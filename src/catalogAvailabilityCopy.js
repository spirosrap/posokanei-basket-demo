export const coverageCopy = {
  el: {
    upstreamBlocked: "η δημόσια υπηρεσία PosoKanei επέστρεψε προσωρινά HTTP 403",
    upstreamTimedOut: "έληξε ο χρόνος αναμονής για απάντηση από το PosoKanei",
    upstreamConnectionFailed: "απέτυχε η σύνδεση με το PosoKanei",
    publicationTimedOut: "καθυστέρησε η δημοσίευση στον server",
    publicationFailed: "απέτυχε η δημοσίευση στον server της εφαρμογής",
    catalogVerificationFailed: "απέτυχε ο έλεγχος του καταλόγου στον server της εφαρμογής",
    refreshRunnersFailed: "απέτυχαν όλες οι προσπάθειες συγχρονισμού· οι αιτίες καταγράφηκαν ανά μηχάνημα",
    refreshRunnerFailed: "παρουσιάστηκε πρόβλημα στο μηχάνημα συγχρονισμού",
    refreshCoverageDegradedTitle: "Η νέα λήψη είχε ασυνήθιστα λιγότερα δεδομένα.",
    refreshSnapshotExplanation:
      "Η εφαρμογή δεν ρωτά το PosoKanei σε κάθε άνοιγμα. Χρησιμοποιεί τον πιο πρόσφατο αυτόματα συγχρονισμένο κατάλογο.",
    refreshAttempt: ({ time, error }) =>
      ` Τελευταία προσπάθεια: ${time} (${error}). Η εφαρμογή θα ξαναδοκιμάσει αυτόματα μέσα στην επόμενη ώρα.`,
    unavailablePricesBody: "Οι άλλες αλυσίδες ενημερώνονται. Τα προϊόντα χωρίς τιμές μένουν στο καλάθι, εκτός πλάνου, μέχρι να επανέλθει η πηγή.",
    kritikosTransitionTitle: "Ο Κρητικός εντάσσεται στο δίκτυο Μασούτης",
    kritikosTransitionBody: "Το PosoKanei δεν δημοσιεύει αυτή τη στιγμή ξεχωριστές τιμές για τον Κρητικό. Στη σύγκριση καλαθιού ο Μασούτης υπολογίζεται μία φορά, με τις δικές του τιμές.",
    kritikosHistory: "Ιστορικό τιμών Κρητικού (JSON)",
  },
  en: {
    upstreamBlocked: "the public PosoKanei service temporarily returned HTTP 403",
    upstreamTimedOut: "the request to PosoKanei timed out",
    upstreamConnectionFailed: "the connection to PosoKanei failed",
    publicationTimedOut: "publication to the server timed out",
    publicationFailed: "publication to the app server failed",
    catalogVerificationFailed: "catalogue verification on the app server failed",
    refreshRunnersFailed: "all refresh attempts failed; each machine's failure was recorded",
    refreshRunnerFailed: "a refresh machine encountered a problem",
    refreshCoverageDegradedTitle: "The new download contained unusually less data.",
    refreshSnapshotExplanation:
      "The app does not contact PosoKanei on every page load. It uses the latest automatically synchronized catalogue.",
    refreshAttempt: ({ time, error }) =>
      ` Latest attempt: ${time} (${error}). The app will retry automatically within the next hour.`,
    unavailablePricesBody: "Other chains keep updating. Unpriced products stay in your basket, outside the plan, until the source recovers.",
    kritikosTransitionTitle: "Kritikos stores are joining Masoutis",
    kritikosTransitionBody: "PosoKanei currently lists no separate Kritikos prices. Basket comparisons count Masoutis once, using its own prices.",
    kritikosHistory: "Historical Kritikos prices (JSON)",
  },
};
