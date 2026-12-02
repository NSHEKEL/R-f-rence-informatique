# Faire du PC vendeur le serveur EasyGest

Planifier la bascule hors activité. Ne jamais laisser les deux PC accepter des ventes sur deux bases différentes.

## 1. Identifier et sauvegarder la bonne base

Sur l'ancien serveur, relever la version, l'adresse utilisée par les postes, le dossier de données et la base réellement ouverte. Une variable `DATABASE_URL` dans `.env` peut changer la base. Le défaut installé est `C:\ProgramData\EasyGest\easygest.db`, mais une installation ancienne peut utiliser `%APPDATA%\EasyGest` ou `%USERPROFILE%\ReferenceInformatique\reference.db`. Ne pas se fier seulement au nom du fichier.

Relever les nombres de ventes, articles et utilisateurs ainsi que les dernières références et caisses ouvertes. Dans Paramètres, faire une sauvegarde intégrée ZIP, puis la faire inspecter par l'écran de restauration : intégrité et empreinte doivent être valides. Conserver une copie du ZIP hors de ce PC (clé USB ou disque externe) et vérifier qu'elle est lisible. Conserver également, en lieu sûr, la configuration `.env` et les clés de signature : elles ne font pas partie du ZIP. Ne pas envoyer ces secrets par messagerie.

Vérifier le rapprochement de **chaque poste**, y compris ses tickets provisoires et anciens journaux. Ne pas effacer les données du navigateur. Si des tickets restent à transmettre, les traiter avant la bascule ; sinon garder le poste et ses originaux pour un rapprochement administrateur contrôlé.

## 2. Arrêter l'ancien serveur

Fermer EasyGest sur les postes. Sur l'ancien serveur, ouvrir le Planificateur de tâches Windows, sélectionner **EasyGest Server**, arrêter puis désactiver la tâche. Fermer toutes les fenêtres EasyGest et vérifier dans le Gestionnaire des tâches qu'aucun processus EasyGest serveur ne reste actif. Garder une copie hors ligne du dossier de données, après cet arrêt. Ne pas copier seulement un `.db` ouvert : des transactions peuvent se trouver dans son fichier `-wal`.

## 3. Installer le nouveau serveur sur le PC vendeur

Installer la même version d'EasyGest avec l'option **Ordinateur principal**. Vérifier que le dossier de données partagé est accessible au lancement normal et à la tâche Windows exécutée sous SYSTEM. Restaurer le ZIP vérifié dans Paramètres, puis redémarrer EasyGest pour appliquer la restauration. Ne pas utiliser EasyGestRecuperation pour cela : cet outil récupère les comptes, pas la base complète.

Réactiver ou transférer la licence selon la procédure de licence. Ne pas copier l'identifiant matériel d'un autre PC pour contourner l'activation. Préserver la clé de signature de l'ancien serveur si nécessaire, ou reconnecter les comptes proprement. Ne jamais publier cette clé.

## 4. Donner une adresse stable au PC vendeur

**Méthode recommandée : réservation DHCP sur la box.** Dans Paramètres Windows → Réseau et Internet → propriétés de la connexion Ethernet, relever l'adresse physique (MAC). Ouvrir l'interface de la box, rubrique LAN/DHCP, créer une réservation associant cette MAC à une IP libre du réseau local. Appliquer, reconnecter le PC, puis vérifier l'adresse dans `ipconfig`.

**Alternative : IPv4 statique Windows.** Relever d'abord dans `ipconfig /all` le masque, la passerelle, les DNS et le réseau. Faire choisir une adresse libre, hors de la plage DHCP ou exclue sur la box. Windows → Réseau et Internet → Paramètres réseau avancés → options de carte → Ethernet → Propriétés → Protocole Internet version 4 : saisir IP, masque, passerelle et DNS du réseau. Ne pas inventer de passerelle/DNS et ne pas utiliser une IP déjà attribuée. Vérifier la connexion locale avant de continuer.

## 5. Relier les postes à la base unique

Sur le nouveau PC vendeur/serveur, enregistrer **http://127.0.0.1:8000** comme adresse serveur. Sur tous les autres postes, y compris l'ancien serveur devenu client, enregistrer **http://IP_DU_PC_VENDEUR:8000** depuis l'écran de connexion ou Paramètres → serveur central, puis recharger/reconnecter. Vérifier explicitement qu'aucun poste ne conserve l'ancienne adresse. Ne pas réactiver la tâche serveur centrale sur l'ancien PC.

Le backend local d'un client reste utilisé pour sa fenêtre et ses périphériques ; il ne doit pas devenir une deuxième base de vente. Ne jamais ouvrir le fichier SQLite à travers un partage réseau : les clients passent par HTTP.

## 6. Contrôler avant de reprendre

- Le réseau Windows du serveur est **privé**. Dans le pare-feu, la règle EasyGest autorise TCP **8000**, profil privé, sous-réseau local. Ne pas ouvrir ce port sur Internet. Un port alternatif 8001 n'est pas équivalent : régler le conflit du port 8000.
- La tâche **EasyGest Server** démarre bien après redémarrage du nouveau PC, sans créer une instance concurrente ni une autre base. L'anti-veille garde le serveur éveillé ; l'écran peut s'éteindre. Un arrêt, une mise en veille forcée ou une coupure électrique restent possibles : prévoir une alimentation fiable.
- Licence, utilisateurs, comptages ventes/articles, dernières références, caisses et soldes correspondent aux relevés. Se reconnecter avec les vrais comptes.
- Installer et sélectionner l'imprimante dans le compte Windows qui vend. Vérifier le nom exact de sa file ; une imprimante visible seulement pour l'ancien compte ou SYSTEM ne suffit pas. Faire un ticket 58/80 mm.
- Faire deux ventes de contrôle simultanées depuis les deux postes, avec des références distinctes. Vérifier qu'elles apparaissent une seule fois dans la même liste, que le stock est commun, que les références provisoires sont rapprochées et que chaque imprimante sort son ticket. Annuler les ventes de contrôle par la procédure habituelle si nécessaire.
- Tester la déconnexion/reconnexion d'un client, sa file conservée et la clôture refusée tant que ses tickets restent à rapprocher.

## 7. Retour arrière

Avant la reprise réelle : arrêter la tâche et tous les processus sur le nouveau serveur, remettre l'ancien serveur en service sur sa base conservée, réactiver sa tâche et rétablir les anciennes adresses sur les clients. Ne jamais faire tourner les deux bases en parallèle.

**Si de vraies ventes ont déjà eu lieu sur le nouveau serveur**, ne pas restaurer simplement l'ancienne copie : ces ventes seraient perdues. Arrêter les écritures, sauvegarder et vérifier la base la plus récente et toutes les files de postes ; organiser une restauration contrôlée de cette base récente vers l'ancien PC avec l'administrateur. Garder les deux originaux tant que le rapprochement n'est pas terminé.

**Ne jamais copier, supprimer ou échanger les dossiers `offline` des postes.** Ils contiennent des journaux, identités et clés propres à chacun. Ne pas vider le stockage navigateur : sa base IndexedDB `easygest-receipts` contient aussi les tickets provisoires et les correspondances avec les références officielles. Ces fichiers locaux ne sont pas inclus dans le ZIP de sauvegarde du serveur : les rapprocher sur chaque poste avant une réinstallation ou un changement de profil Windows.
