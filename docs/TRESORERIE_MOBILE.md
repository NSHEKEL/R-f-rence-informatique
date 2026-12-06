# Trésorerie et consultation mobile — 2.18.65

Le téléphone envoie les opérations au relais central. Le magasin les applique à la synchronisation avec les droits réels du responsable connecté. « En attente » ne signifie pas « appliquée ». Une opération refusée garde son motif. Le même identifiant de requête n'est appliqué qu'une fois.

Dans **Trésorerie et rapports**, choisir le magasin, la période et l'ordre chronologique. Les dates sont inclusives, selon le calendrier UTC déjà utilisé par le serveur (heure de Côte d'Ivoire). Les anciens appels sans dates et les paramètres `days` restent acceptés. Les ventes et dépenses visibles restent limitées aux droits du compte. Une liste de ventes contient au maximum 100 tickets ; le total de période est calculé sur toutes les ventes synchronisées, moins les retours de cette période. Les dépenses sont paginées par 500 après filtrage, avec un total portant sur toute la période.

## Opérations

- **Versement bancaire** : caisse → banque ; validation selon les droits existants. Ce n'est ni une vente ni une charge. Ne pas ressaisir le versement comme dépense.
- **Retrait bancaire** : banque → caisse ouverte du responsable ; diminue la banque et augmente cette caisse.
- **Transfert entre caisses** : caisse ouverte du responsable → autre caisse ouverte ; deux mouvements liés dans une transaction unique. Impossible vers la même caisse.
- **Entrée, sortie, correction** : opérations en espèces, avec montant positif, date/heure et motif obligatoire. La correction est identifiée séparément et conservée dans l'historique.
- **Dépense** : paiement en espèces ou par un compte bancaire ; conserve sa qualification de charge.
- **Avance au personnel** : créance sur le travailleur, payée en espèces ou par banque. Ce n'est pas une seconde charge de salaire. Elle est enregistrée et listée ; aucune retenue automatique sur un bulletin n'est créée. Le rapprochement de l'avance avec une retenue de paie reste une opération administrative à contrôler.

## Soldes

**Banque = versements validés − retraits − dépenses payées sur ce compte − avances payées sur ce compte.** Aucun solde initial non documenté n'est inventé. Les soldes de début/fin de période utilisent les dates des opérations et leur état de validation actuel ; ils ne constituent pas un historique des changements de validation.

Le solde attendu d'une caisse conserve la formule existante : fonds + ventes/règlements espèces + entrées − sorties − remboursements − dépenses espèces − versements espèces validés + ajustement Mobile Money. Retraits, transferts et avances espèces y passent par leurs mouvements liés, sans seconde déduction. La somme des soldes des sessions d'une période suit le récapitulatif de caisse : ce n'est pas un solde physique unique à conserver de mois en mois.

Les données du téléphone restent une copie synchronisée : vérifier la dernière synchronisation. Les limites de rétention et d'envoi de l'installation restent applicables ; une période personnalisée n'invente pas des données jamais synchronisées.

## Android

Retour ferme d'abord le détail, puis revient à l'accueil. À l'accueil, deux appuis en moins de deux secondes quittent l'application. Les anciens APK bénéficient de l'historique des sections ; la confirmation de sortie et l'enregistrement Android nécessitent le nouvel APK.

Les exports PDF et Excel utilisent le sélecteur de fichiers Android, sans autorisation générale d'accès au stockage. L'annulation ne produit pas de fichier. L'ancien comportement navigateur reste disponible si le pont Android n'existe pas. Excel utilise le format `.xls` SpreadsheetML, pas `.xlsx`.
