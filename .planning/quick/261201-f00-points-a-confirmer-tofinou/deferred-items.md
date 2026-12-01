# Éléments reportés — 261201-f00

- Scénario `brest-avion` (tools/regate-e2e.mjs, vers la l. 3539) en échec à chaque passage, y compris sur la tête de départ ac839e4
  (avant tout changement de cette tâche, vérifié dans un arbre de travail temporaire) : hors réseau à Brest, l’app affiche désormais
  l’instantané météo embarqué en v45 (data/brest.wx-snapshot.json, du 27/11, couvre le 27 au 29/11) : « Aucune prévision pour ce jour.
  Les prévisions chargées sont celles embarquées dans l’app le 27/11/2026 05:50 : elles ne couvrent pas le samedi 5 décembre… ». Le
  scénario attend encore l’avis `#wxNone` « Pas encore de prévision chargée (hors ligne) », qui n’apparaît que sans aucune donnée.
  Attente du scénario à mettre à jour (comportement de la v45), hors du périmètre de cette tâche. Tant qu’elle n’est pas corrigée, la
  série Chromium complète est à 46/47 et la v46 n’est pas faite (règle : release seulement avec la série complète verte).
