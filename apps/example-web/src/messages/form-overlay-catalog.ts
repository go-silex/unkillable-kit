export type FormOverlayMessages = {
  saving: string
  formOverlayClose: string
  formOverlayDiscardTitle: string
  formOverlayDiscardDescription: string
  formOverlayDiscardConfirm: string
  formOverlayDiscardKeep: string
  dsCreateDialogDescription: string
  dsCreateSheetDescription: string
  dsCreateRefuse: string
  dsCreateRefusal: string
}

export const formOverlayEn: FormOverlayMessages = {
  saving: 'Saving…',
  formOverlayClose: 'Close',
  formOverlayDiscardTitle: 'Discard the draft?',
  formOverlayDiscardDescription: 'Unsaved changes will be lost.',
  formOverlayDiscardConfirm: 'Discard',
  formOverlayDiscardKeep: 'Keep editing',
  dsCreateDialogDescription: 'Create an object without leaving the screen with a short form.',
  dsCreateSheetDescription: 'Create an object with multiple fields in a side panel.',
  dsCreateRefuse: 'Enter “Demo” as the title to simulate a rejected save.',
  dsCreateRefusal: 'Save rejected: this title is already in use.',
}

export const formOverlayFr: FormOverlayMessages = {
  saving: 'Enregistrement…',
  formOverlayClose: 'Fermer',
  formOverlayDiscardTitle: 'Abandonner le brouillon ?',
  formOverlayDiscardDescription: 'Les modifications non enregistrées seront perdues.',
  formOverlayDiscardConfirm: 'Abandonner',
  formOverlayDiscardKeep: 'Continuer la saisie',
  dsCreateDialogDescription: 'Créez un objet sans quitter l’écran avec un formulaire court.',
  dsCreateSheetDescription: 'Créez un objet avec plusieurs champs dans un volet dédié.',
  dsCreateRefuse: 'Saisissez « Demo » comme titre pour simuler un refus.',
  dsCreateRefusal: 'Enregistrement refusé : ce titre est déjà utilisé.',
}
